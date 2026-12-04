// Session building, serving, answering and summaries.
// Which concepts a session asks about comes from FSRS (server/scheduler.ts): one memory card per
// concept, scheduled in days, with exam-date mode pulling reviews in before each exam.
import { coverageFor } from "./coverage.ts";
import { getFormat } from "../formats/index.ts";
import { parseRecallResponse } from "../formats/recall.ts";
import type { Presented } from "../formats/types.ts";
import type { Course, Exam, Source, Unit } from "../shared/schema.ts";
import { isTestedIn } from "../shared/validate.ts";
import { addDays, clock, examDay, startOfDay } from "./clock.ts";
import { now, transaction, type DB } from "./db.ts";
import { applyReview, loadReviewStates, recallAt, TARGET_RECALL } from "./scheduler.ts";

export const SESSION_FORMATS = ["mcq", "recall"]; // formats a session can show
const MAX_RETESTS_PER_CONCEPT = 2;
const RETEST_GAP: [number, number] = [3, 6];
const ELABORATION_GAP: [number, number] = [2, 4];
const AT_RISK_DAYS = 7; // within this many days of an exam, daily review tops up with concepts at risk by exam day
const FINAL_WINDOW_DAYS = 4; // aim to have seen every concept before this many days out
const MEMORISED_AFTER = 3; // every version of a concept seen this often → it needs new versions

export type SessionKind = "daily" | "focused" | "new";
export const SESSION_KINDS: SessionKind[] = ["daily", "focused", "new"];

export interface QueueItem {
  questionId: string;
  conceptId: string;
  unitId: string;
  retest: boolean; // a "second look" after a multiple-choice miss
  elaboration?: boolean; // a typed-recall prompt added after a miss or an unsure answer
  presented?: Presented;
  servedAt?: string;
}

export class UserError extends Error {}

// ---------- helpers ----------

export function loadCourse(db: DB, courseId: string): Course {
  const row = db.prepare("SELECT config_json FROM courses WHERE id = ?").get(courseId) as { config_json: string } | undefined;
  if (!row) throw new UserError(`Unknown course "${courseId}"`);
  return JSON.parse(row.config_json);
}

function loadExam(course: Course, examId: string): Exam {
  const exam = course.exams.find((e) => e.id === examId);
  if (!exam) throw new UserError(`Unknown exam "${examId}"`);
  return exam;
}

/** Whether you've marked this exam complete (server/results.ts), and its grade so far. */
export function completedResult(db: DB, courseId: string, examId: string) {
  const r = db.prepare("SELECT completed_at, grade FROM exam_results WHERE course_id = ? AND exam_id = ?").get(courseId, examId) as
    | { completed_at: string; grade: number | null }
    | undefined;
  return r ? { completedAt: r.completed_at, grade: r.grade == null ? null : Number(r.grade) } : null;
}

/** A completed exam takes no new sessions or mock exams. Its questions stay available to other exams that cover the same units. */
function assertOpen(db: DB, courseId: string, examId: string) {
  if (completedResult(db, courseId, examId))
    throw new UserError("This exam is complete, so it takes no new sessions. Its questions are still used by any later exam that covers the same lectures.");
}

export { loadExam };

const isAvailable = (u: Unit) => (u.status ?? "complete") !== "planned";
const testedUnits = (course: Course, exam: Exam) => course.units.filter((u) => isAvailable(u) && isTestedIn(exam, u));

export function unitLabel(u: { kind: string; number?: number | null; title: string }): string {
  const kind = u.kind.charAt(0).toUpperCase() + u.kind.slice(1);
  return u.number != null ? `${kind} ${u.number} (${u.title})` : `${kind}: ${u.title}`;
}

function randInt(lo: number, hi: number) {
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

export function daysUntil(exam: Exam, at: Date): number {
  return Math.round((examDay(exam.date).getTime() - startOfDay(at).getTime()) / 86_400_000);
}

/** Split `size` across keys by share, largest-remainder rounding. */
export function apportion(shares: Record<string, number>, size: number): Record<string, number> {
  const keys = Object.keys(shares);
  const total = keys.reduce((a, k) => a + shares[k], 0) || 1;
  const raw = keys.map((k) => ({ k, x: (shares[k] / total) * size }));
  const out: Record<string, number> = Object.fromEntries(raw.map(({ k, x }) => [k, Math.floor(x)]));
  let left = size - Object.values(out).reduce((a, b) => a + b, 0);
  for (const { k } of raw.sort((a, b) => (b.x % 1) - (a.x % 1))) {
    if (left <= 0) break;
    out[k]++;
    left--;
  }
  return out;
}

// ---------- candidates ----------

export interface Candidate {
  conceptId: string;
  name: string;
  unitId: string;
  kind: string;
  seen: boolean;
  firstSeenAt: string | null;
  due: boolean; // due today or earlier
  dueAt: Date | null;
  boost: boolean; // last review was a confident miss
  recallNow: number;
  recallAtExam: number;
  questions: { id: string; angle: string | null; shown: number; format: string }[];
  lastQuestion: string | null;
  lastAngle: string | null;
  tiebreak: number;
}

export function loadCandidates(db: DB, course: Course, exam: Exam, at: Date, onlyUnits?: string[]): Candidate[] {
  let tested = testedUnits(course, exam);
  if (onlyUnits?.length) tested = tested.filter((u) => onlyUnits.includes(u.id));
  if (!tested.length) return [];
  const unitById = new Map(tested.map((u) => [u.id, u]));
  const marks = tested.map(() => "?").join(",");
  const fmtMarks = SESSION_FORMATS.map(() => "?").join(",");

  const concepts = db
    .prepare(`SELECT id, name, unit_id FROM concepts WHERE course_id = ? AND status = 'active' AND unit_id IN (${marks})`)
    .all(course.id, ...tested.map((u) => u.id)) as { id: string; name: string; unit_id: string }[];
  const questions = db
    .prepare(
      `SELECT q.id, q.concept_id, q.angle, q.format,
         (SELECT COUNT(*) FROM attempts a WHERE a.course_id = q.course_id AND a.question_id = q.id) AS shown
       FROM questions q WHERE q.course_id = ? AND q.status = 'active' AND q.format IN (${fmtMarks})`,
    )
    .all(course.id, ...SESSION_FORMATS) as { id: string; concept_id: string; angle: string | null; shown: number; format: string }[];
  const last = db
    .prepare(
      `SELECT a.concept_id, a.question_id, q.angle, f.first_at
       FROM attempts a
       JOIN (SELECT concept_id, MAX(id) AS mid, MIN(answered_at) AS first_at FROM attempts WHERE course_id = ? GROUP BY concept_id) f ON a.id = f.mid
       LEFT JOIN questions q ON q.course_id = a.course_id AND q.id = a.question_id`,
    )
    .all(course.id) as { concept_id: string; question_id: string; angle: string | null; first_at: string }[];
  const lastBy = new Map(last.map((r) => [r.concept_id, r]));
  const qsBy = new Map<string, Candidate["questions"]>();
  for (const q of questions) {
    if (!qsBy.has(q.concept_id)) qsBy.set(q.concept_id, []);
    qsBy.get(q.concept_id)!.push({ id: q.id, angle: q.angle, shown: Number(q.shown), format: q.format });
  }
  const states = loadReviewStates(db, course.id);
  const tomorrow = addDays(startOfDay(at), 1);
  const examAt = examDay(exam.date);

  return concepts
    .filter((c) => qsBy.get(c.id)?.some((q) => q.format === "mcq")) // multiple choice is the core format
    .map((c) => {
      const l = lastBy.get(c.id);
      const st = states.get(c.id);
      const card = st?.card ?? null;
      return {
        conceptId: c.id,
        name: c.name,
        unitId: c.unit_id,
        kind: unitById.get(c.unit_id)!.kind,
        seen: !!card || !!l,
        firstSeenAt: l?.first_at ?? null,
        due: !!card && card.due < tomorrow,
        dueAt: card ? card.due : null,
        boost: !!st?.boost,
        recallNow: recallAt(card, at),
        recallAtExam: recallAt(card, examAt),
        questions: qsBy.get(c.id)!,
        lastQuestion: l?.question_id ?? null,
        lastAngle: l?.angle ?? null,
        tiebreak: Math.random(),
      };
    });
}

// Orderings: confident misses first, then whatever is most likely forgotten.
const byNeed = (a: Candidate, b: Candidate) => Number(b.boost) - Number(a.boost) || a.recallNow - b.recallNow || a.tiebreak - b.tiebreak;
const byExamRisk = (a: Candidate, b: Candidate) => a.recallAtExam - b.recallAtExam || a.tiebreak - b.tiebreak;
const byRandom = (a: Candidate, b: Candidate) => a.tiebreak - b.tiebreak;

function chooseVersion(c: Candidate, used: Set<string>, format = "mcq"): string | null {
  const options = c.questions.filter((q) => q.format === format && !used.has(q.id));
  if (!options.length) return null;
  options.sort(
    (x, y) =>
      Number(x.id === c.lastQuestion) - Number(y.id === c.lastQuestion) ||
      Number(x.angle != null && x.angle === c.lastAngle) - Number(y.angle != null && y.angle === c.lastAngle) ||
      x.shown - y.shown ||
      Math.random() - 0.5,
  );
  return options[0].id;
}

/** Order items so neighbours come from different units and a concept doesn't repeat within 3 items. */
function interleave(items: QueueItem[]): QueueItem[] {
  const rest = items.slice();
  const out: QueueItem[] = [];
  while (rest.length) {
    const prev = out[out.length - 1];
    const recent = new Set(out.slice(-3).map((i) => i.conceptId));
    let idx = rest.findIndex((i) => i.unitId !== prev?.unitId && !recent.has(i.conceptId));
    if (idx < 0) idx = rest.findIndex((i) => !recent.has(i.conceptId));
    if (idx < 0) idx = 0;
    out.push(rest.splice(idx, 1)[0]);
  }
  return out;
}

/** Take up to `slots` candidates from an ordered pool, split across content kinds by the exam's mix. */
function fillByMix(pool: Candidate[], slots: number, shares: Record<string, number>, take: (c: Candidate) => boolean): number {
  const byKind = new Map<string, Candidate[]>();
  for (const c of pool) {
    if (!byKind.has(c.kind)) byKind.set(c.kind, []);
    byKind.get(c.kind)!.push(c);
  }
  const cursor = new Map([...byKind.keys()].map((k) => [k, 0]));
  let left = slots;
  let taken = 0;
  while (left > 0) {
    const open = [...byKind.keys()].filter((k) => cursor.get(k)! < byKind.get(k)!.length);
    if (!open.length) break;
    const quota = apportion(Object.fromEntries(open.map((k) => [k, shares[k] || 1e-6])), left);
    let progress = false;
    for (const k of open) {
      const list = byKind.get(k)!;
      let q = Math.max(quota[k], open.length === 1 ? left : 0);
      while (q > 0 && cursor.get(k)! < list.length && left > 0) {
        const c = list[cursor.get(k)!];
        cursor.set(k, cursor.get(k)! + 1);
        if (take(c)) {
          q--;
          left--;
          taken++;
          progress = true;
        }
      }
    }
    if (!progress && open.every((k) => quota[k] === 0)) {
      // Rounding gave every open kind 0 — give the slot to the kind with the largest share.
      const k = open.sort((a, b) => (shares[b] || 0) - (shares[a] || 0))[0];
      const list = byKind.get(k)!;
      const c = list[cursor.get(k)!];
      cursor.set(k, cursor.get(k)! + 1);
      if (take(c)) {
        left--;
        taken++;
      }
      continue;
    }
    if (!progress) break;
  }
  return taken;
}

// ---------- create ----------

export interface CreateOptions {
  courseId: string;
  examId: string;
  size: number;
  kind?: SessionKind;
  units?: string[]; // focused / new material: which units
  minutes?: number; // timed study: keep serving questions until this many minutes have passed
}

/** Questions are added to a timed session this many at a time, as it runs low. */
export const TIMED_CHUNK = 20;

export function createSession(db: DB, opts: CreateOptions) {
  const kind: SessionKind = opts.kind ?? "daily";
  if (!SESSION_KINDS.includes(kind)) throw new UserError(`Unknown session type "${kind}".`);
  const minutes = opts.minutes ?? null;
  if (minutes != null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 240)) throw new UserError("A timed session must be between 1 and 240 minutes.");
  const size = minutes != null ? TIMED_CHUNK : opts.size;
  if (!Number.isInteger(size) || size < 1 || size > 200) throw new UserError("Session size must be between 1 and 200.");
  const course = loadCourse(db, opts.courseId);
  const exam = loadExam(course, opts.examId);
  assertOpen(db, course.id, exam.id);
  const at = clock();
  const units = kind === "daily" ? undefined : opts.units;
  if (!loadCandidates(db, course, exam, at, units).length)
    throw new UserError(units?.length ? "Those units have no questions yet." : "There are no questions for this exam's tested content yet. Seed a unit first.");
  const { queue, counts } = buildQueue(db, course, exam, kind, size, units, at);
  if (!queue.length) throw new UserError("You've already seen every concept in these units. Try focused study instead.");

  const parts = [
    counts.due && `${counts.due} due for review`,
    counts.new && `${counts.new} new`,
    counts.atRisk && `${counts.atRisk} at risk before the exam`,
    counts.weak && `${counts.weak} weakest`,
    counts.extra && `${counts.extra} extra practice`,
    counts.repeat && `${counts.repeat} other versions`,
  ].filter(Boolean);
  if (counts.recall) parts.push(`${counts.recall} typed`);
  const note =
    minutes != null
      ? `Timed study: ${minutes} minutes. Questions keep coming until the time is up; the question you're on when it runs out still counts. First up: ${parts.join(" · ")}.`
      : `This session: ${parts.join(" · ")}.` + (queue.length < size ? ` Only ${queue.length} questions are available, so it's shorter than ${size}.` : "");
  const startedAt = now();
  const settings = {
    requestedSize: minutes != null ? null : size, kind, units: units ?? null, counts,
    ...(minutes != null ? { minutes, endsAt: new Date(new Date(startedAt).getTime() + minutes * 60_000).toISOString() } : {}),
  };
  const res = db
    .prepare(
      `INSERT INTO sessions (course_id, exam_id, kind, size, settings_json, queue_json, position, started_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(course.id, exam.id, kind, queue.length, JSON.stringify(settings), JSON.stringify(queue), startedAt);
  return { sessionId: Number(res.lastInsertRowid), size: queue.length, note, counts, minutes };
}

/**
 * Choose a session's questions. `exclude` (concepts already in a timed session) and `usedQuestions`
 * let a timed session top itself up with concepts and versions it hasn't shown yet.
 */
function buildQueue(
  db: DB, course: Course, exam: Exam, kind: SessionKind, size: number, units: string[] | undefined, at: Date,
  exclude: Set<string> = new Set(), usedQuestions: Set<string> = new Set(),
) {
  const cands = loadCandidates(db, course, exam, at, units).filter((c) => !exclude.has(c.conceptId));

  const shares = Object.fromEntries([...new Set(cands.map((c) => c.kind))].map((k) => [k, exam.contentMix[k] ?? 0]));
  const items: QueueItem[] = [];
  const used = new Set<string>(usedQuestions);
  const picked = new Map<string, Candidate>();
  const take = (c: Candidate) => {
    if (picked.has(c.conceptId)) return false;
    const qid = chooseVersion(c, used);
    if (!qid) return false;
    used.add(qid);
    picked.set(c.conceptId, c);
    items.push({ questionId: qid, conceptId: c.conceptId, unitId: c.unitId, retest: false });
    return true;
  };
  const counts = { due: 0, new: 0, atRisk: 0, weak: 0, extra: 0, repeat: 0, recall: 0 };
  const stage = (label: keyof typeof counts, pool: Candidate[], cap = Infinity) => {
    const slots = Math.min(cap, size - items.length);
    if (slots > 0) counts[label] += fillByMix(pool.filter((c) => !picked.has(c.conceptId)), slots, shares, take);
  };

  const due = cands.filter((c) => c.due).sort(byNeed);
  const unseen = cands.filter((c) => !c.seen).sort(byRandom);
  const seenNotDue = cands.filter((c) => c.seen && !c.due);
  const daysLeft = daysUntil(exam, at);

  if (kind === "daily") {
    // New concepts: at least the daily allowance, more if that's what it takes to see everything
    // before the final pre-exam window. Already introduced today counts against it.
    const today = startOfDay(at);
    const introducedToday = cands.filter((c) => c.firstSeenAt && new Date(c.firstSeenAt) >= today).length;
    const perDay = course.defaults?.newConceptsPerDay ?? 8;
    const pace = daysLeft > FINAL_WINDOW_DAYS ? Math.ceil(unseen.length / (daysLeft - FINAL_WINDOW_DAYS)) : unseen.length;
    const newCap = Math.max(0, Math.max(perDay, pace) - introducedToday);

    // Order: due reviews → today's new allowance → concepts at risk by exam day → more new concepts
    // (you asked for this many; unseen material beats reviewing early) → extra practice, weakest first.
    stage("due", due);
    stage("new", unseen, newCap);
    if (daysLeft >= 0 && daysLeft <= AT_RISK_DAYS) stage("atRisk", seenNotDue.filter((c) => c.recallAtExam < TARGET_RECALL).sort(byExamRisk));
    stage("new", unseen);
    stage("extra", seenNotDue.slice().sort(byNeed));
  } else if (kind === "focused") {
    stage("due", due);
    stage("weak", seenNotDue.slice().sort(byNeed));
    stage("new", unseen);
  } else {
    stage("new", unseen);
  }

  // Fewer concepts than the session size: add other versions of the chosen concepts, still by the mix.
  if (kind !== "new") {
    const order = [...picked.values()];
    const another = (c: Candidate) => {
      const qid = chooseVersion(c, used);
      if (!qid) return false;
      used.add(qid);
      items.push({ questionId: qid, conceptId: c.conceptId, unitId: c.unitId, retest: false });
      return true;
    };
    for (let round = 0; round < 5 && items.length < size; round++) {
      const n = fillByMix(order, size - items.length, shares, another);
      counts.repeat += n;
      if (!n) break;
    }
  }

  // Swap a share of the questions (default 20%) for typed recall on concepts you've already seen,
  // so you explain ideas in your own words, not only recognise them. New material stays multiple choice.
  if (kind !== "new") {
    const share = course.defaults?.recallShare ?? 0.2;
    const want = Math.round(Math.min(items.length, size) * share);
    const swappable = items
      .slice(0, size)
      .map((it, i) => ({ it, i, c: picked.get(it.conceptId)! }))
      .filter(({ c }) => c.seen && c.questions.some((q) => q.format === "recall" && !used.has(q.id)))
      .sort(() => Math.random() - 0.5);
    const swapped = new Set<string>();
    for (const { it, c } of swappable) {
      if (counts.recall >= want) break;
      if (swapped.has(c.conceptId)) continue; // at most one typed question per concept
      const rid = chooseVersion(c, used, "recall");
      if (!rid) continue;
      used.add(rid);
      it.questionId = rid;
      swapped.add(c.conceptId);
      counts.recall++;
    }
  }

  return { queue: interleave(items.slice(0, size)), counts };
}

// ---------- serve & answer ----------

interface SessionRow {
  id: number;
  course_id: string;
  exam_id: string;
  settings_json: string;
  queue_json: string;
  position: number;
  started_at: string;
  ended_at: string | null;
}

function loadSession(db: DB, id: number) {
  const s = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
  if (!s) throw new UserError(`Unknown session ${id}`);
  return { row: s, queue: JSON.parse(s.queue_json) as QueueItem[] };
}

function loadQuestion(db: DB, courseId: string, questionId: string) {
  const r = db.prepare("SELECT payload_json, format FROM questions WHERE course_id = ? AND id = ?").get(courseId, questionId) as
    | { payload_json: string; format: string }
    | undefined;
  if (!r) throw new Error(`Question ${questionId} is missing from the database`);
  return { q: JSON.parse(r.payload_json), format: getFormat(r.format) };
}

interface TimedSettings {
  kind: SessionKind;
  units: string[] | null;
  minutes?: number;
  endsAt?: string;
  pausedAt?: string | null; // a timed session on pause since then (its clock is stopped)
  pauses?: { from: string; to: string }[]; // finished pauses, left out of study time
}

/** Paused stretches of a session (an open pause runs to `until`), as millisecond ranges. */
function pauseRanges(settings: { pausedAt?: string | null; pauses?: { from: string; to: string }[] }, until: number): [number, number][] {
  const out = (settings.pauses ?? []).map((p) => [Date.parse(p.from), Date.parse(p.to)] as [number, number]);
  if (settings.pausedAt) out.push([Date.parse(settings.pausedAt), until]);
  return out;
}

/**
 * Pause or resume a timed session. Pausing stops its clock; resuming pushes the end time back by
 * however long the pause lasted. Paused time doesn't count as study time.
 */
export function pauseSession(db: DB, sessionId: number, paused: boolean) {
  return transaction(db, () => {
    const { row } = loadSession(db, sessionId);
    if (row.ended_at) throw new UserError("This session has ended.");
    const settings = JSON.parse(row.settings_json ?? "{}") as TimedSettings;
    if (!settings.minutes || !settings.endsAt) throw new UserError("Only timed sessions can be paused.");
    const at = clock();
    if (paused && !settings.pausedAt) settings.pausedAt = at.toISOString();
    if (!paused && settings.pausedAt) {
      const held = Math.max(0, at.getTime() - Date.parse(settings.pausedAt));
      settings.pauses = [...(settings.pauses ?? []), { from: settings.pausedAt, to: at.toISOString() }];
      settings.endsAt = new Date(Date.parse(settings.endsAt) + held).toISOString();
      settings.pausedAt = null;
    }
    db.prepare("UPDATE sessions SET settings_json = ? WHERE id = ?").run(JSON.stringify(settings), sessionId);
    return { pausedAt: settings.pausedAt ?? null, endsAt: settings.endsAt };
  });
}

/** Longest a post-study break can be: the two-minute countdown, plus a little time to come back to the screen. */
export const BREAK_CAP_MS = 3 * 60_000;

/**
 * Record the quiet break taken after a session or mock exam, so it counts as study time. One per
 * session: recording again replaces it.
 */
export function recordBreak(db: DB, sessionId: number, ms: number) {
  const { row } = loadSession(db, sessionId);
  if (!row.ended_at) throw new UserError("The break comes after the session ends.");
  if (!Number.isFinite(ms) || ms <= 0) throw new UserError("A break needs a length.");
  const length = Math.min(BREAK_CAP_MS, Math.round(ms));
  const settings = JSON.parse(row.settings_json ?? "{}");
  settings.break = { at: new Date(clock().getTime() - length).toISOString(), ms: length };
  db.prepare("UPDATE sessions SET settings_json = ? WHERE id = ?").run(JSON.stringify(settings), sessionId);
  return settings.break as { at: string; ms: number };
}

/** Study time spent outside TestEd, logged by hand, newest first. */
export function studyLog(db: DB, courseId: string, examId: string) {
  return (db.prepare("SELECT id, at, minutes, note FROM study_log WHERE course_id = ? AND exam_id = ? ORDER BY at DESC, id DESC").all(courseId, examId) as {
    id: number; at: string; minutes: number; note: string | null;
  }[]).map((r) => ({ id: Number(r.id), at: r.at, minutes: Number(r.minutes), note: r.note }));
}

export function logStudy(db: DB, input: { courseId: string; examId: string; at: string; minutes: number; note?: string }) {
  loadExam(loadCourse(db, input.courseId), input.examId);
  if (!Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > 16 * 60) throw new UserError("Logged time must be between 1 minute and 16 hours.");
  const t = Date.parse(input.at);
  if (!Number.isFinite(t)) throw new UserError("When was it? That date didn't make sense.");
  if (t > clock().getTime() + 24 * 3_600_000) throw new UserError("You can't log study time in the future.");
  const note = input.note?.trim().slice(0, 200) || null;
  db.prepare("INSERT INTO study_log (course_id, exam_id, at, minutes, note, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    input.courseId, input.examId, new Date(t).toISOString(), input.minutes, note, now(),
  );
  return studyLog(db, input.courseId, input.examId);
}

export function deleteStudyLog(db: DB, id: number) {
  const r = db.prepare("SELECT course_id, exam_id FROM study_log WHERE id = ?").get(id) as { course_id: string; exam_id: string } | undefined;
  if (!r) throw new UserError("That entry is already gone.");
  db.prepare("DELETE FROM study_log WHERE id = ?").run(id);
  return studyLog(db, r.course_id, r.exam_id);
}

/** A timed session's clock, or null for a session with a fixed number of questions. */
function timerOf(row: SessionRow) {
  const s = JSON.parse(row.settings_json ?? "{}") as TimedSettings;
  return s.minutes && s.endsAt ? { minutes: s.minutes, endsAt: s.endsAt, settings: s } : null;
}

export function currentItem(db: DB, sessionId: number) {
  const { row, queue } = loadSession(db, sessionId);
  if (row.ended_at) return { done: true as const, sessionId };
  const timer = timerOf(row);
  if (timer) {
    const next = queue[row.position];
    // Time's up: finish the question already on screen, but don't start another. (A paused clock never runs out.)
    if (!timer.settings.pausedAt && clock() >= new Date(timer.endsAt) && !next?.presented) {
      endSession(db, sessionId);
      return { done: true as const, sessionId };
    }
    // Running low: add more questions, preferring concepts and versions this session hasn't shown.
    if (queue.length - row.position <= 2) {
      const course = loadCourse(db, row.course_id);
      const exam = loadExam(course, row.exam_id);
      const units = timer.settings.units ?? undefined;
      const inQueue = new Set(queue.map((i) => i.conceptId));
      const usedQ = new Set(queue.map((i) => i.questionId));
      let more = buildQueue(db, course, exam, timer.settings.kind, TIMED_CHUNK, units, clock(), inQueue, usedQ).queue;
      if (!more.length && timer.settings.kind !== "new") more = buildQueue(db, course, exam, timer.settings.kind, TIMED_CHUNK, units, clock(), new Set(), usedQ).queue;
      if (!more.length && timer.settings.kind !== "new") more = buildQueue(db, course, exam, timer.settings.kind, TIMED_CHUNK, units, clock()).queue;
      if (more.length) {
        queue.push(...more);
        db.prepare("UPDATE sessions SET queue_json = ?, size = ? WHERE id = ?").run(JSON.stringify(queue), queue.length, sessionId);
      }
    }
  }
  if (row.position >= queue.length) {
    if (timer) endSession(db, sessionId); // nothing left to ask (e.g. every new concept seen)
    return { done: true as const, sessionId };
  }
  const item = queue[row.position];
  const { q, format } = loadQuestion(db, row.course_id, item.questionId);
  if (!item.presented) {
    item.presented = format.present(q, Math.random);
    item.servedAt = now();
    db.prepare("UPDATE sessions SET queue_json = ? WHERE id = ?").run(JSON.stringify(queue), sessionId);
  }
  return {
    // Typed recall: how many key points the model answer has, shown up front as empty boxes.
    keyPointCount: q.format === "recall" ? (q.keyPoints as string[]).length : 0,
    done: false as const,
    sessionId,
    courseId: row.course_id,
    position: row.position + 1,
    total: queue.length,
    timer: timer ? { minutes: timer.minutes, endsAt: timer.endsAt, pausedAt: timer.settings.pausedAt ?? null } : null,
    retest: item.retest,
    elaboration: !!item.elaboration,
    questionId: item.questionId,
    presented: item.presented!,
  };
}

export interface AnswerInput {
  questionId: string;
  /** mcq: the chosen option ID · recall: { text, selfGrade, keyPointsHit } */
  response: unknown;
  confidence?: "sure" | "unsure" | null;
  responseMs?: number;
}

/** For the current typed-recall item: the model answer and key points, shown once you've written yours. */
export function revealRecall(db: DB, sessionId: number, questionId: string) {
  const { row, queue } = loadSession(db, sessionId);
  const item = queue[row.position];
  if (!item || item.questionId !== questionId) throw new UserError("That question isn't the current one.");
  const { q } = loadQuestion(db, row.course_id, item.questionId);
  if (q.format !== "recall") throw new UserError("Not a typed-recall question.");
  return {
    modelAnswer: q.modelAnswer as string,
    keyPoints: q.keyPoints as string[],
    concept: conceptInfo(db, row.course_id, item.conceptId),
    sources: formatSources(db, row.course_id, q.sources),
  };
}

function versionsOf(db: DB, courseId: string, conceptId: string, format: string): string[] {
  return (db
    .prepare("SELECT id FROM questions WHERE course_id = ? AND concept_id = ? AND status = 'active' AND format = ?")
    .all(courseId, conceptId, format) as { id: string }[]).map((r) => r.id);
}

export function answer(db: DB, sessionId: number, input: AnswerInput) {
  return transaction(db, () => {
    const { row, queue } = loadSession(db, sessionId);
    if (row.ended_at) throw new UserError("This session has ended.");
    if (JSON.parse(row.settings_json ?? "{}").pausedAt) throw new UserError("This session is paused. Resume it to answer.");
    const item = queue[row.position];
    if (!item || item.questionId !== input.questionId || !item.presented)
      throw new UserError("That question isn't the current one (it may already be answered).");
    const { q, format } = loadQuestion(db, row.course_id, item.questionId);
    const isRecall = q.format === "recall";
    let confidence: "sure" | "unsure" | null = null;
    if (isRecall) {
      try {
        parseRecallResponse(input.response);
      } catch (e) {
        throw new UserError((e as Error).message);
      }
    } else {
      if (input.confidence !== "sure" && input.confidence !== "unsure") throw new UserError("Choose Sure or Unsure first.");
      confidence = input.confidence;
      if (!item.presented.options.some((o) => o.id === input.response)) throw new UserError("Unknown option.");
    }
    const fb = format.feedback(q, item.presented, input.response);
    const selfGrade = fb.format === "recall" ? fb.selfGrade : null;
    const answeredAt = clock();
    const practiceOnly = item.retest || !!item.elaboration;

    const res = db
      .prepare(
        `INSERT INTO attempts (session_id, course_id, question_id, concept_id, format, is_retest, purpose, presented_json,
           response_json, correct, self_grade, confidence, response_ms, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, row.course_id, item.questionId, item.conceptId, q.format, practiceOnly ? 1 : 0,
        item.elaboration ? "elaboration" : null, JSON.stringify(item.presented),
        JSON.stringify(isRecall ? parseRecallResponse(input.response) : input.response), fb.correct ? 1 : 0, selfGrade, confidence,
        input.responseMs != null ? Math.round(input.responseMs) : null, answeredAt.toISOString());

    // The first answer to a concept in a session is its review for spaced repetition; second looks,
    // elaboration prompts and repeat versions in the same session are practice and don't move the schedule.
    const attemptId = Number(res.lastInsertRowid);
    if (!practiceOnly) {
      const already = db
        .prepare("SELECT 1 FROM attempts WHERE session_id = ? AND concept_id = ? AND rating IS NOT NULL")
        .get(sessionId, item.conceptId);
      if (!already) {
        const { grade } = applyReview(db, loadCourse(db, row.course_id), item.conceptId, item.unitId, fb.correct, confidence, answeredAt, selfGrade);
        db.prepare("UPDATE attempts SET rating = ? WHERE id = ?").run(grade, attemptId);
      }
    }

    const used = new Set(queue.map((i) => i.questionId));
    // A multiple-choice miss brings the concept back a few questions later, in a different version if there is one.
    let retestQueued = false;
    if (!isRecall && !fb.correct && queue.filter((i) => i.conceptId === item.conceptId && i.retest).length < MAX_RETESTS_PER_CONCEPT) {
      const versions = versionsOf(db, row.course_id, item.conceptId, "mcq");
      const pick = versions.find((v) => !used.has(v)) ?? versions.find((v) => v !== item.questionId) ?? item.questionId;
      const at = Math.min(queue.length, row.position + 1 + randInt(...RETEST_GAP));
      queue.splice(at, 0, { questionId: pick, conceptId: item.conceptId, unitId: item.unitId, retest: true });
      used.add(pick);
      retestQueued = true;
    }

    // A miss or an unsure answer also earns an elaboration prompt on the same concept: explain it in
    // your own words a little later, while it's still fresh but no longer on screen.
    let elaborationQueued = false;
    const elaborations = queue.filter((i) => i.elaboration).length;
    const cap = Math.max(2, Math.ceil(queue.filter((i) => !i.retest && !i.elaboration).length / 5));
    if (!isRecall && !item.elaboration && (!fb.correct || confidence === "unsure") && elaborations < cap) {
      const pick = versionsOf(db, row.course_id, item.conceptId, "recall").find((v) => !used.has(v));
      if (pick) {
        const at = Math.min(queue.length, row.position + 1 + randInt(...ELABORATION_GAP));
        queue.splice(at, 0, { questionId: pick, conceptId: item.conceptId, unitId: item.unitId, retest: false, elaboration: true });
        elaborationQueued = true;
      }
    }
    db.prepare("UPDATE sessions SET queue_json = ?, position = ? WHERE id = ?").run(JSON.stringify(queue), row.position + 1, sessionId);

    return {
      attemptId,
      confidence,
      retestQueued,
      elaborationQueued,
      concept: conceptInfo(db, row.course_id, item.conceptId),
      sources: formatSources(db, row.course_id, q.sources),
      ...fb,
    };
  });
}

function conceptInfo(db: DB, courseId: string, conceptId: string) {
  const c = db
    .prepare(
      `SELECT c.id, c.name, c.summary, u.kind, u.number, u.title FROM concepts c
       JOIN units u ON u.course_id = c.course_id AND u.id = c.unit_id WHERE c.course_id = ? AND c.id = ?`,
    )
    .get(courseId, conceptId) as { id: string; name: string; summary: string | null; kind: string; number: number | null; title: string };
  return { id: c.id, name: c.name, summary: c.summary, unit: unitLabel(c) };
}

function formatSources(db: DB, courseId: string, sources: Source[]) {
  const units = new Map(
    (db.prepare("SELECT id, kind, number, title FROM units WHERE course_id = ?").all(courseId) as any[]).map((u) => [u.id, u]),
  );
  return sources.map((s) => ({
    role: s.role,
    text: `${units.has(s.unit) ? unitLabel(units.get(s.unit)) : s.unit}, ${s.ref}`,
  }));
}

/**
 * An already-answered question, rebuilt exactly as it was shown and answered, for looking back
 * (Cmd-Z). Read-only: it never changes the attempt or the queue.
 *   before: the attempt just before this one (omit for the latest)
 *   after:  the attempt just after this one
 */
export function reviewAttempt(db: DB, sessionId: number, opts: { before?: number; after?: number }) {
  loadSession(db, sessionId);
  const row = (
    opts.after != null
      ? db.prepare("SELECT * FROM attempts WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT 1").get(sessionId, opts.after)
      : opts.before != null
        ? db.prepare("SELECT * FROM attempts WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT 1").get(sessionId, opts.before)
        : db.prepare("SELECT * FROM attempts WHERE session_id = ? ORDER BY id DESC LIMIT 1").get(sessionId)
  ) as any;
  if (!row) return { found: false as const };
  const { q, format } = loadQuestion(db, row.course_id, row.question_id);
  const presented: Presented = JSON.parse(row.presented_json);
  const response = JSON.parse(row.response_json);
  const fb = format.feedback(q, presented, response);
  const count = (sql: string) => Number((db.prepare(sql).get(sessionId, row.id) as { n: number }).n);
  return {
    found: true as const,
    attemptId: Number(row.id),
    questionId: row.question_id as string,
    courseId: row.course_id as string,
    position: count("SELECT COUNT(*) AS n FROM attempts WHERE session_id = ? AND id <= ?"),
    retest: !!row.is_retest && row.purpose !== "elaboration",
    elaboration: row.purpose === "elaboration",
    presented,
    choice: typeof response === "string" ? response : "",
    confidence: row.confidence as "sure" | "unsure" | null,
    hasEarlier: count("SELECT COUNT(*) AS n FROM attempts WHERE session_id = ? AND id < ?") > 0,
    result: {
      attemptId: Number(row.id),
      confidence: row.confidence as "sure" | "unsure" | null,
      retestQueued: false,
      elaborationQueued: false,
      concept: conceptInfo(db, row.course_id, row.concept_id),
      sources: formatSources(db, row.course_id, q.sources),
      ...fb,
    },
  };
}

export function endSession(db: DB, sessionId: number) {
  // Ending while paused closes the pause first, so it's kept out of study time.
  const row = db.prepare("SELECT settings_json, ended_at FROM sessions WHERE id = ?").get(sessionId) as { settings_json: string; ended_at: string | null } | undefined;
  if (row && !row.ended_at && JSON.parse(row.settings_json ?? "{}").pausedAt) pauseSession(db, sessionId, false);
  db.prepare("UPDATE sessions SET ended_at = COALESCE(ended_at, ?) WHERE id = ?").run(now(), sessionId);
}

// ---------- summary ----------

export function summary(db: DB, sessionId: number) {
  const { row, queue } = loadSession(db, sessionId);
  const attempts = db
    .prepare(
      `SELECT a.*, c.name AS concept_name, u.kind, u.number, u.title FROM attempts a
       JOIN concepts c ON c.course_id = a.course_id AND c.id = a.concept_id
       JOIN units u ON u.course_id = c.course_id AND u.id = c.unit_id
       WHERE a.session_id = ? ORDER BY a.id`,
    )
    .all(sessionId) as any[];
  // The score is multiple choice on the first try, like the real exam. Typed answers are reported separately.
  const first = attempts.filter((a) => !a.is_retest && a.format === "mcq");
  const retests = attempts.filter((a) => a.is_retest && a.purpose !== "elaboration");
  const typed = attempts.filter((a) => a.format === "recall");
  const pct = (xs: any[]) => (xs.length ? xs.filter((a) => a.correct).length / xs.length : null);

  const prev = db
    .prepare(
      `SELECT s.id, SUM(a.correct) AS right, COUNT(*) AS n FROM sessions s JOIN attempts a ON a.session_id = s.id AND a.is_retest = 0 AND a.format = 'mcq'
       WHERE s.course_id = ? AND s.exam_id = ? AND s.id < ? GROUP BY s.id ORDER BY s.id DESC LIMIT 1`,
    )
    .get(row.course_id, row.exam_id, sessionId) as { right: number; n: number } | undefined;

  const missed = new Map<string, { conceptId: string; name: string; unit: string; misses: number; confidentMiss: boolean; recovered: boolean | null }>();
  for (const a of attempts) {
    if (a.correct || a.self_grade === "partial") continue;
    const m = missed.get(a.concept_id) ?? { conceptId: a.concept_id, name: a.concept_name, unit: unitLabel(a), misses: 0, confidentMiss: false, recovered: null };
    m.misses++;
    if (a.confidence === "sure") m.confidentMiss = true;
    missed.set(a.concept_id, m);
  }
  for (const m of missed.values()) {
    const lastRetest = retests.filter((a) => a.concept_id === m.conceptId).at(-1);
    m.recovered = lastRetest ? !!lastRetest.correct : null;
  }
  const missedList = [...missed.values()].sort(
    (a, b) => Number(b.confidentMiss) - Number(a.confidentMiss) || Number(a.recovered === true) - Number(b.recovered === true) || b.misses - a.misses,
  );
  const shaky = [
    ...new Map(
      first.filter((a) => a.correct && a.confidence === "unsure" && !missed.has(a.concept_id)).map((a) => [a.concept_id, { conceptId: a.concept_id, name: a.concept_name, unit: unitLabel(a) }]),
    ).values(),
  ];
  const sure = first.filter((a) => a.confidence === "sure");
  const lastAt = attempts.at(-1)?.answered_at ?? row.ended_at ?? row.started_at;

  return {
    sessionId,
    courseId: row.course_id,
    examId: row.exam_id,
    finished: row.position >= queue.length,
    answered: attempts.length,
    planned: queue.filter((i) => !i.retest).length,
    ...(() => {
      const st = JSON.parse((db.prepare("SELECT settings_json FROM sessions WHERE id = ?").get(sessionId) as any).settings_json);
      return { requestedSize: (st.requestedSize as number) ?? null, kind: (st.kind as SessionKind) ?? "daily", units: (st.units as string[] | null) ?? null, minutes: (st.minutes as number | undefined) ?? null };
    })(),
    firstTry: { correct: first.filter((a) => a.correct).length, total: first.length, pct: pct(first) },
    retests: { correct: retests.filter((a) => a.correct).length, total: retests.length },
    previousPct: prev && prev.n ? prev.right / prev.n : null,
    durationMs: new Date(lastAt).getTime() - new Date(row.started_at).getTime(),
    sureAccuracy: { correct: sure.filter((a) => a.correct).length, total: sure.length },
    typed: {
      total: typed.length,
      gotIt: typed.filter((a) => a.self_grade === "got_it").length,
      partial: typed.filter((a) => a.self_grade === "partial").length,
      missed: typed.filter((a) => a.self_grade === "missed").length,
    },
    missed: missedList,
    shaky,
    focus: missedList.slice(0, 3).map((m) => m.name),
  };
}

// ---------- flags ----------

export const FLAG_REASONS = ["wrong_key", "ambiguous", "typo", "length_tell", "other"] as const;

export function flagQuestion(db: DB, input: { courseId: string; questionId: string; attemptId?: number; reason: string; note?: string }) {
  if (!(FLAG_REASONS as readonly string[]).includes(input.reason)) throw new UserError("Unknown flag reason.");
  const q = db.prepare("SELECT id FROM questions WHERE course_id = ? AND id = ?").get(input.courseId, input.questionId);
  if (!q) throw new UserError("Unknown question.");
  db.prepare(`INSERT INTO flags (course_id, question_id, attempt_id, reason, note, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    input.courseId, input.questionId, input.attemptId ?? null, input.reason, input.note?.trim() || null, now(),
  );
  // A possibly wrong or ambiguous question is held back until Claude fixes it and it's re-imported.
  if (input.reason === "wrong_key" || input.reason === "ambiguous")
    db.prepare("UPDATE questions SET status = 'flagged' WHERE course_id = ? AND id = ? AND status = 'active'").run(input.courseId, input.questionId);
}

// ---------- overview ----------

export function overview(db: DB, changed: (courseId: string) => string[]) {
  const courses = db.prepare("SELECT id, config_json FROM courses ORDER BY id").all() as { id: string; config_json: string }[];
  const at = clock();
  return courses.map(({ id, config_json }) => {
    const course: Course = JSON.parse(config_json);
    const conceptCounts = new Map(
      (db.prepare("SELECT unit_id, COUNT(*) AS n FROM concepts WHERE course_id = ? AND status = 'active' GROUP BY unit_id").all(id) as any[]).map((r) => [r.unit_id, Number(r.n)]),
    );
    const qCounts = new Map(
      (db.prepare(`SELECT primary_unit_id AS u, COUNT(*) AS n FROM questions WHERE course_id = ? AND status = 'active' GROUP BY primary_unit_id`).all(id) as any[]).map((r) => [r.u, Number(r.n)]),
    );
    const openFlags = Number((db.prepare("SELECT COUNT(*) AS n FROM flags WHERE course_id = ? AND resolved_at IS NULL").get(id) as any).n);
    const changedUnits = changed(id);
    return {
      id,
      name: course.name,
      defaultSize: course.defaults?.sessionSize ?? 20,
      openFlags,
      exams: course.exams.map((exam) => {
        const units = course.units.filter((u) => exam.units.includes(u.id));
        const tested = units.filter((u) => isTestedIn(exam, u));
        // First-try scores of the five most recent sessions for this exam (for the home screen).
        const recent = recentSessions(db, id, exam.id);
        const mocks = db
          .prepare(
            `SELECT s.id, s.ended_at, (SELECT SUM(correct) FROM attempts WHERE session_id = s.id) AS correct, s.size
             FROM sessions s WHERE s.course_id = ? AND s.exam_id = ? AND s.kind = 'mock' ORDER BY s.id DESC`,
          )
          .all(id, exam.id) as { id: number; ended_at: string | null; correct: number | null; size: number }[];
        const lastMock = mocks.find((m) => m.ended_at);
        return {
          result: completedResult(db, id, exam.id),
          mockDefaultSize: lastMockSize(db, id, exam.id),
          goal: goalFor(db, id, exam.id),
          realExamSize: exam.format?.questions ?? null,
          openMockId: mocks[0] && !mocks[0].ended_at ? Number(mocks[0].id) : null,
          lastMock: lastMock ? { sessionId: Number(lastMock.id), at: lastMock.ended_at!, pct: Number(lastMock.correct ?? 0) / Number(lastMock.size) } : null,
          lastSession: recent[0] ?? null,
          previousSession: recent[1] ?? null,
          recentAverage: recentAverage(recent),
          id: exam.id,
          name: exam.name,
          date: exam.date,
          daysLeft: daysUntil(exam, at),
          progress: examProgress(db, course, exam, at, false),
          contentMix: exam.contentMix,
          units: units.map((u) => ({
            id: u.id,
            label: unitLabel(u),
            kind: u.kind,
            status: u.status ?? "complete",
            tested: tested.includes(u),
            concepts: conceptCounts.get(u.id) ?? 0,
            questions: qCounts.get(u.id) ?? 0,
            sourceChanged: changedUnits.includes(u.id),
          })),
          testedQuestions: tested.reduce((a, u) => a + (qCounts.get(u.id) ?? 0), 0),
        };
      }),
    };
  });
}

// ---------- progress ----------

/**
 * Predicted exam-day recall weighted by the exam's content mix: each tested kind counts for its
 * share of the exam (e.g. lectures 85%, readings 15%), however many concepts it has.
 */
export function mixWeighted(exam: Exam, cands: Pick<Candidate, "kind" | "recallAtExam">[]): number | null {
  const kinds = [...new Set(cands.map((c) => c.kind))];
  const shares = kinds.map((k) => exam.contentMix[k] ?? 0);
  const total = shares.reduce((a, b) => a + b, 0);
  if (!cands.length) return null;
  if (!total) return cands.reduce((a, c) => a + c.recallAtExam, 0) / cands.length;
  return kinds.reduce((sum, k, i) => {
    const cs = cands.filter((c) => c.kind === k);
    return sum + (shares[i] / total) * (cs.reduce((a, c) => a + c.recallAtExam, 0) / cs.length);
  }, 0);
}

export const RECENT_SESSIONS = 5;

/** First-try multiple-choice scores of your latest sessions for an exam (not mocks), newest first; answers before `before` only, if given. */
export function recentSessions(db: DB, courseId: string, examId: string, before?: string) {
  return (db
    .prepare(
      `SELECT s.id, MAX(a.answered_at) AS at, SUM(a.correct) AS correct, COUNT(*) AS total
       FROM sessions s JOIN attempts a ON a.session_id = s.id AND a.is_retest = 0 AND a.format = 'mcq' AND a.answered_at < ?
       WHERE s.course_id = ? AND s.exam_id = ? AND s.kind != 'mock' GROUP BY s.id ORDER BY s.id DESC LIMIT ${RECENT_SESSIONS}`,
    )
    .all(before ?? "9999", courseId, examId) as { id: number; at: string; correct: number; total: number }[]).map((r) => ({
    sessionId: Number(r.id),
    at: r.at,
    correct: Number(r.correct),
    total: Number(r.total),
    pct: Number(r.correct) / Number(r.total),
  }));
}

/**
 * First-try score over your last few sessions together: every question counts once, so one short,
 * lucky session can't swing it the way it swings "last session". Null until there are 2 sessions.
 */
export function recentAverage(recent: { correct: number; total: number }[]) {
  if (recent.length < 2) return null;
  const correct = recent.reduce((a, r) => a + r.correct, 0);
  const total = recent.reduce((a, r) => a + r.total, 0);
  return { sessions: recent.length, correct, total, pct: total ? correct / total : 0 };
}

const IDLE_CAP_MS = 5 * 60_000; // a gap longer than this between answers counts as 5 minutes (you stepped away)
const MOCK_CAP_MS = 3 * 3_600_000;

/**
 * Time spent studying for an exam: within each session, the time from the start to the first answer
 * and between consecutive answers (so reading feedback counts), with long idle gaps capped.
 * Mock exams are answered all at once on submit, so their whole sitting counts, up to 3 hours.
 */
export function studyTime(db: DB, courseId: string, examId: string): number {
  return studyTimeByHour(db, courseId, examId).reduce((a, b) => a + b.ms + b.loggedMs, 0);
}

/**
 * Study time in UTC hours ("2026-12-02T14"), oldest first. Hours rather than days so the browser can
 * group them into days in your own time zone (the server's clock may be UTC).
 * - `ms`: time in TestEd: each gap up to an answer, minus any time the session was paused, capped as
 *   above and credited to the answer's hour; plus the quiet break after a session or mock.
 * - `loggedMs`: time you logged by hand for study outside TestEd.
 * - `breakMs`: how much of `ms` was breaks (already counted in `ms`).
 */
export function studyTimeByHour(db: DB, courseId: string, examId: string): { hour: string; ms: number; loggedMs: number; breakMs: number }[] {
  const byHour = new Map<string, { ms: number; loggedMs: number; breakMs: number }>();
  const add = (t: number, ms: number, key: "ms" | "loggedMs" | "breakMs") => {
    const hour = new Date(t).toISOString().slice(0, 13);
    const cur = byHour.get(hour) ?? { ms: 0, loggedMs: 0, breakMs: 0 };
    cur[key] += ms;
    byHour.set(hour, cur);
  };
  const sessions = db
    .prepare("SELECT id, kind, started_at, ended_at, settings_json FROM sessions WHERE course_id = ? AND exam_id = ?")
    .all(courseId, examId) as { id: number; kind: string; started_at: string; ended_at: string | null; settings_json: string }[];
  const info = new Map(sessions.map((r) => [Number(r.id), r]));
  const rows = db
    .prepare(
      `SELECT s.id, a.answered_at FROM sessions s JOIN attempts a ON a.session_id = s.id
       WHERE s.course_id = ? AND s.exam_id = ? ORDER BY s.id, a.answered_at`,
    )
    .all(courseId, examId) as { id: number; answered_at: string }[];
  let last: { id: number; t: number } | null = null;
  for (const r of rows) {
    const s = info.get(Number(r.id))!;
    const settings = JSON.parse(s.settings_json ?? "{}");
    const t = Date.parse(r.answered_at);
    const prev = last?.id === r.id ? last.t : Date.parse(s.started_at);
    const paused = pauseRanges(settings, t).reduce((a, [from, to]) => a + Math.max(0, Math.min(to, t) - Math.max(from, prev)), 0);
    const cap = s.kind === "mock" ? MOCK_CAP_MS : IDLE_CAP_MS;
    add(t, Math.min(cap, Math.max(0, t - prev - paused)), "ms");
    last = { id: Number(r.id), t };
  }
  for (const s of sessions) {
    const b = JSON.parse(s.settings_json ?? "{}").break as { at: string; ms: number } | undefined;
    if (b && b.ms > 0) {
      add(Date.parse(b.at), Math.min(BREAK_CAP_MS, b.ms), "ms");
      add(Date.parse(b.at), Math.min(BREAK_CAP_MS, b.ms), "breakMs"); // the part of ms that was breaks
    }
  }
  for (const l of db.prepare("SELECT at, minutes FROM study_log WHERE course_id = ? AND exam_id = ?").all(courseId, examId) as { at: string; minutes: number }[])
    add(Date.parse(l.at), Number(l.minutes) * 60_000, "loggedMs");
  return [...byHour].sort(([a], [b]) => a.localeCompare(b)).map(([hour, v]) => ({ hour, ...v }));
}

/**
 * Where you stand for one exam: what's due, what's unseen, and how much you're predicted to recall
 * on exam day (FSRS retrievability at the exam date; unseen concepts count as 0).
 */
export function examProgress(db: DB, course: Course, exam: Exam, at = clock(), detail = true) {
  const cands = loadCandidates(db, course, exam, at);
  const weekEnd = addDays(startOfDay(at), 8);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const seen = cands.filter((c) => c.seen);
  const examUnits = course.units.filter((u) => exam.units.includes(u.id) && isTestedIn(exam, u));
  const summary = {
    concepts: cands.length,
    seen: seen.length,
    unseen: cands.length - seen.length,
    dueNow: cands.filter((c) => c.due).length,
    dueWeek: cands.filter((c) => c.dueAt && c.dueAt < weekEnd).length,
    examRecall: mixWeighted(exam, cands),
    studyMs: studyTime(db, course.id, exam.id),
    recallNow: mean(seen.map((c) => c.recallNow)),
    // "based on seeded content" until every tested unit is released and seeded
    complete: examUnits.every((u) => (u.status ?? "complete") === "complete" && cands.some((c) => c.unitId === u.id)),
    needsNewVersions: cands.filter((c) => c.questions.filter((q) => q.format === "mcq").every((q) => q.shown >= MEMORISED_AFTER)).length,
  };
  if (!detail) return { ...summary, units: [], weakest: [], memorised: [] };
  return {
    ...summary,
    units: examUnits.map((u) => {
      const cs = cands.filter((c) => c.unitId === u.id);
      const s = cs.filter((c) => c.seen);
      return {
        id: u.id,
        label: unitLabel(u),
        status: u.status ?? "complete",
        concepts: cs.length,
        seen: s.length,
        dueNow: cs.filter((c) => c.due).length,
        recallNow: mean(s.map((c) => c.recallNow)),
        examRecall: mean(cs.map((c) => c.recallAtExam)),
      };
    }),
    // Ranked by predicted exam-day recall: right after a review everything looks ~100% "now",
    // even a miss, so the exam-day figure is what separates shaky concepts from solid ones.
    weakest: seen
      .slice()
      .sort((a, b) => Number(b.boost) - Number(a.boost) || a.recallAtExam - b.recallAtExam)
      .slice(0, 8)
      .map((c) => ({ conceptId: c.conceptId, name: c.name, unitId: c.unitId, recallAtExam: c.recallAtExam, boost: c.boost, due: c.due })),
    memorised: cands
      .filter((c) => c.questions.filter((q) => q.format === "mcq").every((q) => q.shown >= MEMORISED_AFTER))
      .map((c) => ({ conceptId: c.conceptId, name: c.name })),
  };
}

export function progressFor(db: DB, courseId: string, examId: string) {
  const course = loadCourse(db, courseId);
  const exam = loadExam(course, examId);
  const at = clock();
  return {
    courseId, courseName: course.name, examId, examName: exam.name, date: exam.date, daysLeft: daysUntil(exam, at),
    ...examProgress(db, course, exam, at),
    coverage: coverageFor(db, course, exam),
    mocks: mockHistory(db, courseId, examId),
    studyByHour: studyTimeByHour(db, courseId, examId),
    studyLog: studyLog(db, courseId, examId),
    goal: goalFor(db, courseId, examId),
  };
}

/** Every handed-in mock exam for this exam, oldest first: score, length, and how long it took. */
export function mockHistory(db: DB, courseId: string, examId: string) {
  const rows = db
    .prepare(
      `SELECT s.id, s.started_at, s.ended_at, s.settings_json,
         COUNT(a.id) AS total, COALESCE(SUM(a.correct), 0) AS correct,
         SUM(CASE WHEN a.response_json = 'null' THEN 1 ELSE 0 END) AS blank,
         SUM(CASE WHEN a.confidence = 'unsure' THEN 1 ELSE 0 END) AS unsure
       FROM sessions s JOIN attempts a ON a.session_id = s.id
       WHERE s.course_id = ? AND s.exam_id = ? AND s.kind = 'mock' AND s.ended_at IS NOT NULL
       GROUP BY s.id ORDER BY s.ended_at`,
    )
    .all(courseId, examId) as { id: number; started_at: string; ended_at: string; settings_json: string; total: number; correct: number; blank: number; unsure: number }[];
  return rows.map((r) => ({
    sessionId: Number(r.id),
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: Date.parse(r.ended_at) - Date.parse(r.started_at),
    total: Number(r.total),
    correct: Number(r.correct),
    pct: Number(r.total) ? Number(r.correct) / Number(r.total) : 0,
    blank: Number(r.blank),
    unsure: Number(r.unsure),
    predicted: (JSON.parse(r.settings_json).predictedExamRecall as number | null | undefined) ?? null,
  }));
}

// ---------- mock exams ----------
// A full-length paper in the exam's format and content mix, answered on one page and marked at the
// end, like the real thing. Versions you've seen least are preferred, so it measures recall of the
// idea rather than of the question. Your first answer to each concept counts as its review.

export const MOCK_DEFAULT_SIZE = 50;

/** The length you chose for your latest mock of this exam, so the next one defaults to it (50 before any). */
export function lastMockSize(db: DB, courseId: string, examId: string): number {
  const r = db
    .prepare("SELECT settings_json, size FROM sessions WHERE course_id = ? AND exam_id = ? AND kind = 'mock' ORDER BY id DESC LIMIT 1")
    .get(courseId, examId) as { settings_json: string; size: number } | undefined;
  if (!r) return MOCK_DEFAULT_SIZE;
  const requested = Number(JSON.parse(r.settings_json).requestedSize);
  return Number.isInteger(requested) && requested >= 1 ? requested : Number(r.size);
}

/** Your grade goal for an exam (0–1), or null if you haven't set one. */
export function goalFor(db: DB, courseId: string, examId: string): number | null {
  const r = db.prepare("SELECT goal FROM exam_goals WHERE course_id = ? AND exam_id = ?").get(courseId, examId) as { goal: number } | undefined;
  return r ? Number(r.goal) : null;
}

/** Set (0 < goal ≤ 1) or clear (null) the grade you're aiming for on an exam. */
export function setGoal(db: DB, courseId: string, examId: string, goal: number | null) {
  loadExam(loadCourse(db, courseId), examId);
  if (goal == null) {
    db.prepare("DELETE FROM exam_goals WHERE course_id = ? AND exam_id = ?").run(courseId, examId);
    return { goal: null };
  }
  if (!Number.isFinite(goal) || goal <= 0 || goal > 1) throw new UserError("A grade goal must be between 1% and 100%.");
  db.prepare(
    `INSERT INTO exam_goals (course_id, exam_id, goal, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (course_id, exam_id) DO UPDATE SET goal = excluded.goal, updated_at = excluded.updated_at`,
  ).run(courseId, examId, goal, now());
  return { goal };
}

export function createMock(db: DB, courseId: string, examId: string, size = MOCK_DEFAULT_SIZE) {
  if (!Number.isInteger(size) || size < 1 || size > 200) throw new UserError("A mock exam must have between 1 and 200 questions.");
  const course = loadCourse(db, courseId);
  const exam = loadExam(course, examId);
  assertOpen(db, course.id, exam.id);
  const at = clock();
  const all = loadCandidates(db, course, exam, at);
  const cands = all.filter((c) => c.questions.some((q) => q.format === "mcq"));
  if (!cands.length) throw new UserError("There are no questions for this exam's tested content yet.");
  const shares = Object.fromEntries([...new Set(cands.map((c) => c.kind))].map((k) => [k, exam.contentMix[k] ?? 0]));
  const pool = cands.slice().sort(byRandom);
  const used = new Set<string>();
  const items: QueueItem[] = [];
  const add = (c: Candidate) => {
    const qid = chooseVersion(c, used);
    if (!qid) return false;
    used.add(qid);
    items.push({ questionId: qid, conceptId: c.conceptId, unitId: c.unitId, retest: false });
    return true;
  };
  // Every concept once (by the mix), then second versions if the bank has fewer concepts than the paper.
  for (let round = 0; round < 3 && items.length < size; round++) if (!fillByMix(pool, size - items.length, shares, add)) break;

  const queue = interleave(items);
  for (const it of queue) {
    const { q, format } = loadQuestion(db, course.id, it.questionId);
    it.presented = format.present(q, Math.random);
  }
  const predicted = mixWeighted(exam, all); // what the model predicted just before you sat it, for comparison
  const res = db
    .prepare(
      `INSERT INTO sessions (course_id, exam_id, kind, size, settings_json, queue_json, position, started_at)
       VALUES (?, ?, 'mock', ?, ?, ?, 0, ?)`,
    )
    .run(course.id, exam.id, queue.length, JSON.stringify({ requestedSize: size, kind: "mock", predictedExamRecall: predicted }), JSON.stringify(queue), now());
  return { sessionId: Number(res.lastInsertRowid), size: queue.length };
}

function loadMock(db: DB, sessionId: number) {
  const s = db.prepare("SELECT * FROM sessions WHERE id = ? AND kind = 'mock'").get(sessionId) as (SessionRow & { settings_json: string }) | undefined;
  if (!s) throw new UserError(`Session ${sessionId} isn't a mock exam.`);
  return {
    row: s,
    queue: JSON.parse(s.queue_json) as QueueItem[],
    settings: JSON.parse(s.settings_json) as { predictedExamRecall?: number | null; crossed?: Record<string, string[]> },
  };
}

/** The paper (and, once submitted, the marked answers with explanations). */
export function mockPaper(db: DB, sessionId: number) {
  const { row, queue, settings } = loadMock(db, sessionId);
  const course = loadCourse(db, row.course_id);
  const exam = loadExam(course, row.exam_id);
  const unitById = new Map(course.units.map((u) => [u.id, u]));
  const attempts = new Map(
    (db.prepare("SELECT question_id, response_json, confidence FROM attempts WHERE session_id = ?").all(sessionId) as {
      question_id: string;
      response_json: string;
      confidence: string | null;
    }[]).map((a) => [a.question_id, a]),
  );
  const submitted = !!row.ended_at;
  const items = queue.map((it, i) => {
    const base = { n: i + 1, questionId: it.questionId, unitId: it.unitId, presented: it.presented! };
    if (!submitted) return { ...base, marked: null };
    const a = attempts.get(it.questionId);
    const response = a ? (JSON.parse(a.response_json) as string | null) : null;
    const { q, format } = loadQuestion(db, row.course_id, it.questionId);
    const fb = format.feedback(q, it.presented!, response ?? "") as Extract<ReturnType<typeof format.feedback>, { correctOptionId: string }>;
    return {
      ...base,
      marked: {
        ...fb,
        blank: response == null,
        unsure: a?.confidence === "unsure",
        crossed: settings.crossed?.[it.questionId] ?? [], // options you'd crossed out when you handed in
        concept: conceptInfo(db, row.course_id, it.conceptId),
        sources: formatSources(db, row.course_id, q.sources),
      },
    };
  });
  const byUnit = submitted
    ? course.units.filter((u) => queue.some((it) => it.unitId === u.id)).map(({ id: u }) => {
        const its = items.filter((it) => it.unitId === u);
        return { unitId: u, label: unitById.get(u) ? unitLabel(unitById.get(u)!) : u, correct: its.filter((it) => it.marked?.correct).length, total: its.length };
      })
    : [];
  const correct = items.filter((it) => it.marked?.correct).length;
  return {
    sessionId,
    courseId: course.id,
    courseName: course.name,
    examId: exam.id,
    examName: exam.name,
    minutes: exam.format?.minutes ?? null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    submitted,
    goal: goalFor(db, course.id, exam.id),
    items,
    result: submitted
      ? {
          correct,
          total: items.length,
          pct: items.length ? correct / items.length : 0,
          unsure: items.filter((it) => it.marked?.unsure).length,
          unsureCorrect: items.filter((it) => it.marked?.unsure && it.marked.correct).length,
          blank: items.filter((it) => it.marked?.blank).length,
          predictedExamRecall: settings.predictedExamRecall ?? null,
          byUnit,
        }
      : null,
  };
}

/** Throw away a mock exam you haven't handed in (nothing was recorded for it yet). */
export function discardMock(db: DB, sessionId: number) {
  const { row } = loadMock(db, sessionId);
  if (row.ended_at) throw new UserError("This mock exam has been handed in, so it's part of your history now.");
  transaction(db, () => {
    db.prepare("DELETE FROM attempts WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
  });
}

/** Mark the paper: one attempt per question; the first answer to each concept is its FSRS review. */
export function submitMock(
  db: DB,
  sessionId: number,
  answers: { questionId: string; response: string | null; unsure?: boolean; crossed?: string[] }[],
) {
  transaction(db, () => {
    const { row, queue, settings } = loadMock(db, sessionId);
    if (row.ended_at) throw new UserError("This mock exam has already been submitted.");
    const course = loadCourse(db, row.course_id);
    const given = new Map(answers.map((a) => [a.questionId, a]));
    const at = clock();
    const reviewed = new Set<string>();
    const ins = db.prepare(
      `INSERT INTO attempts (session_id, course_id, question_id, concept_id, format, is_retest, purpose, presented_json,
         response_json, correct, self_grade, confidence, response_ms, answered_at)
       VALUES (?, ?, ?, ?, 'mcq', 0, 'mock', ?, ?, ?, NULL, ?, NULL, ?)`,
    );
    for (const it of queue) {
      const a = given.get(it.questionId);
      const response = a?.response && it.presented!.options.some((o) => o.id === a.response) ? a.response : null;
      const { q } = loadQuestion(db, row.course_id, it.questionId);
      const correct = response === q.answer;
      const confidence = response == null ? null : a?.unsure ? "unsure" : "sure";
      const res = ins.run(sessionId, row.course_id, it.questionId, it.conceptId, JSON.stringify(it.presented), JSON.stringify(response), correct ? 1 : 0, confidence, at.toISOString());
      if (!reviewed.has(it.conceptId)) {
        reviewed.add(it.conceptId);
        const { grade } = applyReview(db, course, it.conceptId, it.unitId, correct, confidence, at, null);
        db.prepare("UPDATE attempts SET rating = ? WHERE id = ?").run(grade, Number(res.lastInsertRowid));
      }
    }
    // Keep what you'd crossed out, so the marked paper shows where your thinking was.
    const crossed: Record<string, string[]> = {};
    for (const it of queue) {
      const ids = (given.get(it.questionId)?.crossed ?? []).filter((x) => it.presented!.options.some((o) => o.id === x));
      if (ids.length) crossed[it.questionId] = [...new Set(ids)];
    }
    db.prepare("UPDATE sessions SET position = ?, ended_at = ?, settings_json = ? WHERE id = ?").run(
      queue.length,
      at.toISOString(),
      JSON.stringify({ ...settings, crossed }),
      sessionId,
    );
  });
  return mockPaper(db, sessionId);
}
