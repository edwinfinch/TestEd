// Session building, serving, answering and summaries.
// Phase 1 scheduling is deliberately simple (see pickPriority); Phase 2 swaps in FSRS per concept.
import { getFormat } from "../formats/index.ts";
import type { Feedback, Presented } from "../formats/types.ts";
import type { Course, Exam, Source, Unit } from "../shared/schema.ts";
import { isTestedIn } from "../shared/validate.ts";
import { now, transaction, type DB } from "./db.ts";

export const SESSION_FORMATS = ["mcq"]; // formats a practice session can show (Phase 3 adds "recall")
const MAX_RETESTS_PER_CONCEPT = 2;
const RETEST_GAP: [number, number] = [3, 6];

export interface QueueItem {
  questionId: string;
  conceptId: string;
  unitId: string;
  retest: boolean;
  presented?: Presented;
  servedAt?: string;
}

export class UserError extends Error {}

// ---------- helpers ----------

function loadCourse(db: DB, courseId: string): Course {
  const row = db.prepare("SELECT config_json FROM courses WHERE id = ?").get(courseId) as { config_json: string } | undefined;
  if (!row) throw new UserError(`Unknown course "${courseId}"`);
  return JSON.parse(row.config_json);
}

function loadExam(course: Course, examId: string): Exam {
  const exam = course.exams.find((e) => e.id === examId);
  if (!exam) throw new UserError(`Unknown exam "${examId}"`);
  return exam;
}

const isAvailable = (u: Unit) => (u.status ?? "complete") !== "planned";

export function unitLabel(u: { kind: string; number?: number | null; title: string }): string {
  const kind = u.kind.charAt(0).toUpperCase() + u.kind.slice(1);
  return u.number != null ? `${kind} ${u.number} (${u.title})` : `${kind}: ${u.title}`;
}

function randInt(lo: number, hi: number) {
  return lo + Math.floor(Math.random() * (hi - lo + 1));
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

interface Candidate {
  conceptId: string;
  unitId: string;
  kind: string;
  tier: number; // lower = sooner
  lastAt: string | null;
  tiebreak: number;
  questions: { id: string; angle: string | null; shown: number }[];
  lastQuestion: string | null;
  lastAngle: string | null;
}

/**
 * Phase 1 priority:
 *   0 last answer wrong and marked sure (confident error → hypercorrection)
 *   1 last answer wrong
 *   2 last answer right but unsure
 *   3 never seen
 *   4 everything else, least recently seen first
 */
function pickPriority(last: { correct: number | null; confidence: string | null } | undefined): number {
  if (!last) return 3;
  if (last.correct === 0) return last.confidence === "sure" ? 0 : 1;
  if (last.confidence === "unsure") return 2;
  return 4;
}

function compareCandidates(a: Candidate, b: Candidate) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.tier === 4 && a.lastAt !== b.lastAt) return (a.lastAt ?? "") < (b.lastAt ?? "") ? -1 : 1;
  return a.tiebreak - b.tiebreak;
}

function chooseVersion(c: Candidate, used: Set<string>): string | null {
  const options = c.questions.filter((q) => !used.has(q.id));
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

// ---------- candidates ----------

function loadCandidates(db: DB, course: Course, exam: Exam): Candidate[] {
  const tested = course.units.filter((u) => isAvailable(u) && isTestedIn(exam, u));
  if (!tested.length) return [];
  const unitById = new Map(tested.map((u) => [u.id, u]));
  const marks = tested.map(() => "?").join(",");
  const fmtMarks = SESSION_FORMATS.map(() => "?").join(",");

  const concepts = db
    .prepare(`SELECT id, unit_id FROM concepts WHERE course_id = ? AND status = 'active' AND unit_id IN (${marks})`)
    .all(course.id, ...tested.map((u) => u.id)) as { id: string; unit_id: string }[];
  const questions = db
    .prepare(
      `SELECT q.id, q.concept_id, q.angle,
         (SELECT COUNT(*) FROM attempts a WHERE a.course_id = q.course_id AND a.question_id = q.id) AS shown
       FROM questions q WHERE q.course_id = ? AND q.status = 'active' AND q.format IN (${fmtMarks})`,
    )
    .all(course.id, ...SESSION_FORMATS) as { id: string; concept_id: string; angle: string | null; shown: number }[];
  const last = db
    .prepare(
      `SELECT a.concept_id, a.question_id, a.correct, a.confidence, a.answered_at, q.angle
       FROM attempts a
       JOIN (SELECT concept_id, MAX(id) AS mid FROM attempts WHERE course_id = ? GROUP BY concept_id) m ON a.id = m.mid
       LEFT JOIN questions q ON q.course_id = a.course_id AND q.id = a.question_id`,
    )
    .all(course.id) as { concept_id: string; question_id: string; correct: number | null; confidence: string | null; answered_at: string; angle: string | null }[];
  const lastBy = new Map(last.map((r) => [r.concept_id, r]));
  const qsBy = new Map<string, Candidate["questions"]>();
  for (const q of questions) {
    if (!qsBy.has(q.concept_id)) qsBy.set(q.concept_id, []);
    qsBy.get(q.concept_id)!.push({ id: q.id, angle: q.angle, shown: Number(q.shown) });
  }

  return concepts
    .filter((c) => qsBy.has(c.id))
    .map((c) => {
      const l = lastBy.get(c.id);
      return {
        conceptId: c.id,
        unitId: c.unit_id,
        kind: unitById.get(c.unit_id)!.kind,
        tier: pickPriority(l),
        lastAt: l?.answered_at ?? null,
        tiebreak: Math.random(),
        questions: qsBy.get(c.id)!,
        lastQuestion: l?.question_id ?? null,
        lastAngle: l?.angle ?? null,
      };
    });
}

// ---------- create ----------

export function createSession(db: DB, courseId: string, examId: string, size: number) {
  if (!Number.isInteger(size) || size < 1 || size > 200) throw new UserError("Session size must be between 1 and 200.");
  const course = loadCourse(db, courseId);
  const exam = loadExam(course, examId);
  const candidates = loadCandidates(db, course, exam).sort(compareCandidates);
  if (!candidates.length) throw new UserError("There are no questions for this exam's tested content yet. Seed a unit first.");

  // Split the session across tested content kinds by the exam's mix, using only kinds that have content.
  const byKind = new Map<string, Candidate[]>();
  for (const c of candidates) {
    if (!byKind.has(c.kind)) byKind.set(c.kind, []);
    byKind.get(c.kind)!.push(c);
  }
  const shares = Object.fromEntries([...byKind.keys()].map((k) => [k, exam.contentMix[k] ?? 0]));
  const quota = apportion(shares, size);

  const items: QueueItem[] = [];
  const used = new Set<string>();
  const take = (c: Candidate) => {
    const qid = chooseVersion(c, used);
    if (!qid) return false;
    used.add(qid);
    items.push({ questionId: qid, conceptId: c.conceptId, unitId: c.unitId, retest: false });
    return true;
  };

  // Round-robin through each kind's priority list; later rounds add other versions of the same
  // concepts only when there are fewer concepts than the session size.
  const pending = { ...quota };
  for (let round = 0; round < 6; round++) {
    let progress = false;
    for (const [kind, list] of byKind) {
      for (const c of list) {
        if (pending[kind] <= 0) break;
        if (items.filter((i) => i.conceptId === c.conceptId).length !== round) continue;
        if (take(c)) {
          pending[kind]--;
          progress = true;
        }
      }
    }
    // Hand any unfilled quota to kinds that still have material.
    const unfilled = Object.values(pending).reduce((a, b) => a + Math.max(0, b), 0);
    if (unfilled > 0) {
      for (const k of Object.keys(pending)) if (pending[k] > 0) pending[k] = 0;
      const open = [...byKind.keys()].filter((k) => byKind.get(k)!.some((c) => c.questions.some((q) => !used.has(q.id))));
      if (open.length) Object.assign(pending, apportion(Object.fromEntries(open.map((k) => [k, shares[k] || 1])), unfilled));
    }
    if (items.length >= size || !progress) break;
  }

  const queue = interleave(items.slice(0, size));
  const note =
    queue.length < size
      ? `Only ${queue.length} questions are available for this exam right now, so the session is shorter than ${size}.`
      : null;
  const t = now();
  const res = db
    .prepare(
      `INSERT INTO sessions (course_id, exam_id, kind, size, settings_json, queue_json, position, started_at)
       VALUES (?, ?, 'practice', ?, ?, ?, 0, ?)`,
    )
    .run(course.id, exam.id, size, JSON.stringify({ requestedSize: size }), JSON.stringify(queue), t);
  return { sessionId: Number(res.lastInsertRowid), size: queue.length, note };
}

// ---------- serve & answer ----------

interface SessionRow {
  id: number;
  course_id: string;
  exam_id: string;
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

export function currentItem(db: DB, sessionId: number) {
  const { row, queue } = loadSession(db, sessionId);
  if (row.ended_at || row.position >= queue.length) return { done: true as const, sessionId };
  const item = queue[row.position];
  if (!item.presented) {
    const { q, format } = loadQuestion(db, row.course_id, item.questionId);
    item.presented = format.present(q, Math.random);
    item.servedAt = now();
    db.prepare("UPDATE sessions SET queue_json = ? WHERE id = ?").run(JSON.stringify(queue), sessionId);
  }
  return {
    done: false as const,
    sessionId,
    courseId: row.course_id,
    position: row.position + 1,
    total: queue.length,
    retest: item.retest,
    questionId: item.questionId,
    presented: item.presented!,
  };
}

export interface AnswerInput {
  questionId: string;
  response: string;
  confidence: "sure" | "unsure";
  responseMs?: number;
}

export function answer(db: DB, sessionId: number, input: AnswerInput) {
  if (input.confidence !== "sure" && input.confidence !== "unsure") throw new UserError("Choose Sure or Unsure first.");
  return transaction(db, () => {
    const { row, queue } = loadSession(db, sessionId);
    if (row.ended_at) throw new UserError("This session has ended.");
    const item = queue[row.position];
    if (!item || item.questionId !== input.questionId || !item.presented)
      throw new UserError("That question isn't the current one (it may already be answered).");
    const { q, format } = loadQuestion(db, row.course_id, item.questionId);
    if (!item.presented.options.some((o) => o.id === input.response)) throw new UserError("Unknown option.");
    const fb: Feedback = format.feedback(q, item.presented, input.response);

    const res = db
      .prepare(
        `INSERT INTO attempts (session_id, course_id, question_id, concept_id, format, is_retest, presented_json,
           response_json, correct, confidence, response_ms, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, row.course_id, item.questionId, item.conceptId, q.format, item.retest ? 1 : 0,
        JSON.stringify(item.presented), JSON.stringify(input.response), fb.correct ? 1 : 0, input.confidence,
        input.responseMs != null ? Math.round(input.responseMs) : null, now());

    // A miss brings the concept back a few questions later, in a different version if there is one.
    let retestQueued = false;
    if (!fb.correct && queue.filter((i) => i.conceptId === item.conceptId && i.retest).length < MAX_RETESTS_PER_CONCEPT) {
      const used = new Set(queue.map((i) => i.questionId));
      const versions = (db
        .prepare(`SELECT id FROM questions WHERE course_id = ? AND concept_id = ? AND status = 'active' AND format IN (${SESSION_FORMATS.map(() => "?").join(",")})`)
        .all(row.course_id, item.conceptId, ...SESSION_FORMATS) as { id: string }[]).map((r) => r.id);
      const pick = versions.find((v) => !used.has(v)) ?? versions.find((v) => v !== item.questionId) ?? item.questionId;
      const at = Math.min(queue.length, row.position + 1 + randInt(...RETEST_GAP));
      queue.splice(at, 0, { questionId: pick, conceptId: item.conceptId, unitId: item.unitId, retest: true });
      retestQueued = true;
    }
    db.prepare("UPDATE sessions SET queue_json = ?, position = ? WHERE id = ?").run(JSON.stringify(queue), row.position + 1, sessionId);

    return {
      attemptId: Number(res.lastInsertRowid),
      confidence: input.confidence,
      retestQueued,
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
    retest: !!row.is_retest,
    presented,
    choice: String(response),
    confidence: row.confidence as "sure" | "unsure",
    hasEarlier: count("SELECT COUNT(*) AS n FROM attempts WHERE session_id = ? AND id < ?") > 0,
    result: {
      attemptId: Number(row.id),
      confidence: row.confidence as "sure" | "unsure",
      retestQueued: false,
      concept: conceptInfo(db, row.course_id, row.concept_id),
      sources: formatSources(db, row.course_id, q.sources),
      ...fb,
    },
  };
}

export function endSession(db: DB, sessionId: number) {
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
  const first = attempts.filter((a) => !a.is_retest);
  const retests = attempts.filter((a) => a.is_retest);
  const pct = (xs: any[]) => (xs.length ? xs.filter((a) => a.correct).length / xs.length : null);

  const prev = db
    .prepare(
      `SELECT s.id, SUM(a.correct) AS right, COUNT(*) AS n FROM sessions s JOIN attempts a ON a.session_id = s.id AND a.is_retest = 0
       WHERE s.course_id = ? AND s.exam_id = ? AND s.id < ? GROUP BY s.id ORDER BY s.id DESC LIMIT 1`,
    )
    .get(row.course_id, row.exam_id, sessionId) as { right: number; n: number } | undefined;

  const missed = new Map<string, { conceptId: string; name: string; unit: string; misses: number; confidentMiss: boolean; recovered: boolean | null }>();
  for (const a of attempts) {
    if (a.correct) continue;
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
    requestedSize: (JSON.parse((db.prepare("SELECT settings_json FROM sessions WHERE id = ?").get(sessionId) as any).settings_json).requestedSize as number) ?? null,
    firstTry: { correct: first.filter((a) => a.correct).length, total: first.length, pct: pct(first) },
    retests: { correct: retests.filter((a) => a.correct).length, total: retests.length },
    previousPct: prev && prev.n ? prev.right / prev.n : null,
    durationMs: new Date(lastAt).getTime() - new Date(row.started_at).getTime(),
    sureAccuracy: { correct: sure.filter((a) => a.correct).length, total: sure.length },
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
  const today = new Date(new Date().toDateString()).getTime();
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
        const [y, m, d] = exam.date.split("-").map(Number);
        // First-try scores of the two most recent sessions for this exam (for the home screen).
        const recent = (db
          .prepare(
            `SELECT s.id, MAX(a.answered_at) AS at, SUM(a.correct) AS correct, COUNT(*) AS total
             FROM sessions s JOIN attempts a ON a.session_id = s.id AND a.is_retest = 0
             WHERE s.course_id = ? AND s.exam_id = ? GROUP BY s.id ORDER BY s.id DESC LIMIT 2`,
          )
          .all(id, exam.id) as { id: number; at: string; correct: number; total: number }[]).map((r) => ({
          sessionId: Number(r.id),
          at: r.at,
          correct: Number(r.correct),
          total: Number(r.total),
          pct: Number(r.correct) / Number(r.total),
        }));
        return {
          lastSession: recent[0] ?? null,
          previousSession: recent[1] ?? null,
          id: exam.id,
          name: exam.name,
          date: exam.date,
          daysLeft: Math.round((new Date(y, m - 1, d).getTime() - today) / 86_400_000),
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
