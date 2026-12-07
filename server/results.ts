// Completed exams (tests), their grades, and the Estimated effort that learns from them.
// Marking an exam complete closes only that exam: no new sessions or mocks for it. Nothing is
// deleted, and its questions stay in the course for later exams that cover the same units
// (cumulative tests reuse them as they are).
import type { Card } from "ts-fsrs";
import type { Course, Exam } from "../shared/schema.ts";
import { addDays, clock, examDay, startOfDay } from "./clock.ts";
import { now, type DB } from "./db.ts";
import {
  calibrate, choosePredictor, confidencePrediction, estimate, fitCurve, mockUnsureRate, PREDICTORS,
  type CurvePoint, type GradedExam, type MockConfidence, type Model, type Predictor,
} from "./estimate.ts";
import { recallAt, replayInto, type ReplayAttempt } from "./scheduler.ts";
import {
  goalFor, loadCandidates, loadCourse, loadExam, mixWeighted, mockHistory, overview, progressFor, recentAverage, recentSessions,
  studyTimeByHour, UserError,
} from "./sessions.ts";

export const SNAPSHOT_VERSION = 2; // 2: mockConfidence
const H = 3_600_000;

/** What TestEd showed going into an exam, frozen when you mark it complete. */
export interface Snapshot {
  version: number;
  cutoff: string; // the end of the exam date, or when you marked it complete if earlier
  examDate: string;
  concepts: number;
  carriedConcepts: number; // concepts also in an earlier exam of the course (cumulative tests)
  priorHours: number; // hours already spent on those concepts while studying for earlier exams
  hours: { app: number; breaks: number; logged: number }; // this exam's own study, in hours
  recall: number | null; // predicted exam-day recall at the cutoff
  lastMock: { pct: number; at: string } | null;
  recentAverage: number | null; // first-try average of the last 5 sessions
  timeline: { day: string; hours: number; recall: number | null }[]; // per study day: own hours so far, exam-day recall that evening
  mockConfidence?: MockConfidence; // your mock answers before the cutoff, by sure / unsure (version 2+)
}

interface ResultRow {
  course_id: string;
  exam_id: string;
  completed_at: string;
  grade: number | null;
  graded_at: string | null;
  include_in_estimates: number;
  snapshot_json: string;
  snapshot_version: number;
  updated_at: string;
  exam_questions: number | null;
  exam_unsure: number | null;
}

const hourStart = (hour: string) => Date.parse(`${hour}:00:00Z`);
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Study for an exam before `cutoff`, in hours. */
function hoursBefore(db: DB, courseId: string, examId: string, cutoff: number) {
  const out = { app: 0, breaks: 0, logged: 0 };
  for (const h of studyTimeByHour(db, courseId, examId)) {
    if (hourStart(h.hour) >= cutoff) continue;
    out.app += (h.ms - h.breakMs) / H;
    out.breaks += h.breakMs / H;
    out.logged += h.loggedMs / H;
  }
  return out;
}

/** Your mock answers for an exam handed in before `cutoff`, split by sure / unsure (blank answers left out). */
export function mockConfidenceBefore(db: DB, courseId: string, examId: string, cutoffIso: string): MockConfidence {
  const rows = db
    .prepare(
      `SELECT a.confidence, COUNT(*) AS total, SUM(a.correct) AS correct
       FROM attempts a JOIN sessions s ON s.id = a.session_id
       WHERE s.course_id = ? AND s.exam_id = ? AND s.kind = 'mock' AND s.ended_at IS NOT NULL AND s.ended_at < ?
         AND a.confidence IN ('sure', 'unsure') AND a.is_retest = 0
       GROUP BY a.confidence`,
    )
    .all(courseId, examId, cutoffIso) as { confidence: "sure" | "unsure"; total: number; correct: number }[];
  const out: MockConfidence = { sure: { correct: 0, total: 0 }, unsure: { correct: 0, total: 0 } };
  for (const r of rows) out[r.confidence] = { correct: Number(r.correct ?? 0), total: Number(r.total) };
  return out;
}

/** Freeze what TestEd showed going into `exam`, as of `cutoff`, by replaying the answers up to then. */
export function buildSnapshot(db: DB, course: Course, exam: Exam, cutoff: Date): Snapshot {
  const cutoffMs = cutoff.getTime();
  const cutoffIso = cutoff.toISOString();
  const examAt = examDay(exam.date);
  const concepts = loadCandidates(db, course, exam, cutoff).map((c) => ({ conceptId: c.conceptId, kind: c.kind }));
  const ids = new Set(concepts.map((c) => c.conceptId));

  const attempts = db
    .prepare(
      `SELECT session_id, concept_id, correct, confidence, self_grade, answered_at, is_retest FROM attempts
       WHERE course_id = ? AND answered_at < ? ORDER BY answered_at, id`,
    )
    .all(course.id, cutoffIso) as unknown as ReplayAttempt[];
  const cards = new Map<string, Card>();
  const seen = new Set<string>();
  const recallNow = () =>
    concepts.length ? mixWeighted(exam, concepts.map((c) => ({ kind: c.kind, recallAtExam: recallAt(cards.get(c.conceptId) ?? null, examAt) }))) : null;

  // Day by day: this exam's own study hours so far, and the exam-day recall the model showed that evening.
  const byDay = new Map<string, number>();
  for (const h of studyTimeByHour(db, course.id, exam.id)) {
    const t = hourStart(h.hour);
    if (t >= cutoffMs) continue;
    const day = localDay(new Date(t));
    byDay.set(day, (byDay.get(day) ?? 0) + (h.ms + h.loggedMs) / H);
  }
  const timeline: Snapshot["timeline"] = [];
  let i = 0;
  let total = 0;
  for (const day of [...byDay.keys()].sort()) {
    const [y, m, d] = day.split("-").map(Number);
    const end = Math.min(cutoffMs, addDays(new Date(y, m - 1, d), 1).getTime());
    const upTo: ReplayAttempt[] = [];
    while (i < attempts.length && Date.parse(attempts[i].answered_at) < end) upTo.push(attempts[i++]);
    replayInto(cards, seen, upTo);
    total += byDay.get(day)!;
    timeline.push({ day, hours: total, recall: recallNow() });
  }
  replayInto(cards, seen, attempts.slice(i));

  // Cumulative tests: concepts this exam shares with earlier exams were already studied for them.
  // Credit each earlier exam's hours to its concepts evenly, and count the share that lands on ours.
  let priorHours = 0;
  const carried = new Set<string>();
  for (const e of course.exams) {
    if (e.id === exam.id || e.date >= exam.date) continue;
    const theirs = loadCandidates(db, course, e, cutoff).map((c) => c.conceptId);
    const shared = theirs.filter((c) => ids.has(c));
    if (!theirs.length || !shared.length) continue;
    shared.forEach((c) => carried.add(c));
    const h = hoursBefore(db, course.id, e.id, cutoffMs);
    priorHours += ((h.app + h.breaks + h.logged) * shared.length) / theirs.length;
  }

  const mocks = mockHistory(db, course.id, exam.id).filter((m) => m.endedAt < cutoffIso);
  const last = mocks[mocks.length - 1];
  const avg = recentAverage(recentSessions(db, course.id, exam.id, cutoffIso));
  return {
    version: SNAPSHOT_VERSION,
    cutoff: cutoffIso,
    examDate: exam.date,
    concepts: concepts.length,
    carriedConcepts: carried.size,
    priorHours,
    hours: hoursBefore(db, course.id, exam.id, cutoffMs),
    recall: recallNow(),
    lastMock: last ? { pct: last.pct, at: last.endedAt } : null,
    recentAverage: avg?.pct ?? null,
    timeline,
    mockConfidence: mockConfidenceBefore(db, course.id, exam.id, cutoffIso),
  };
}

const checkGrade = (grade: number) => {
  if (!Number.isFinite(grade) || grade < 0 || grade > 1) throw new UserError("A grade must be between 0% and 100%.");
};

/** The real exam's question count and how many you were unsure of: whole numbers, unsure ≤ questions. */
function checkCounts(questions: number | null, unsure: number | null) {
  if (questions != null && (!Number.isInteger(questions) || questions < 1 || questions > 1000)) throw new UserError("The number of questions must be a whole number from 1 to 1000.");
  if (unsure != null && (!Number.isInteger(unsure) || unsure < 0)) throw new UserError("The number of unsure questions must be a whole number, 0 or more.");
  if (unsure != null && questions != null && unsure > questions) throw new UserError("You can't be unsure of more questions than the exam had.");
  if (unsure != null && questions == null) throw new UserError("Enter how many questions the exam had too.");
}

/** Mark an exam complete, with its grade or with the grade still pending (null). */
export function completeExam(db: DB, input: { courseId: string; examId: string; grade?: number | null; questions?: number | null; unsure?: number | null }) {
  const course = loadCourse(db, input.courseId);
  const exam = loadExam(course, input.examId);
  if (db.prepare("SELECT 1 FROM exam_results WHERE course_id = ? AND exam_id = ?").get(course.id, exam.id))
    throw new UserError(`${exam.name} is already marked complete.`);
  const grade = input.grade ?? null;
  if (grade != null) checkGrade(grade);
  const questions = input.questions ?? null;
  const unsure = input.unsure ?? null;
  checkCounts(questions, unsure);
  const at = clock();
  const cutoff = new Date(Math.min(at.getTime(), addDays(examDay(exam.date), 1).getTime()));
  const snapshot = buildSnapshot(db, course, exam, cutoff);
  const t = now();
  db.prepare(
    `INSERT INTO exam_results (course_id, exam_id, completed_at, grade, graded_at, include_in_estimates, snapshot_json, snapshot_version, updated_at, exam_questions, exam_unsure)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
  ).run(course.id, exam.id, t, grade, grade != null ? t : null, JSON.stringify(snapshot), SNAPSHOT_VERSION, t, questions, unsure);
  return { ok: true, snapshot };
}

/** Enter or change the grade or question counts of a completed exam, or choose whether it counts toward estimates. */
export function updateResult(
  db: DB,
  input: { courseId: string; examId: string; grade?: number | null; include?: boolean; questions?: number | null; unsure?: number | null },
) {
  const row = db.prepare("SELECT exam_questions, exam_unsure FROM exam_results WHERE course_id = ? AND exam_id = ?").get(input.courseId, input.examId) as
    | { exam_questions: number | null; exam_unsure: number | null }
    | undefined;
  if (!row) throw new UserError("That exam isn't marked complete.");
  const t = now();
  if (input.questions !== undefined || input.unsure !== undefined) {
    const questions = input.questions !== undefined ? input.questions : row.exam_questions;
    const unsure = input.unsure !== undefined ? input.unsure : row.exam_unsure;
    checkCounts(questions, unsure);
    db.prepare("UPDATE exam_results SET exam_questions = ?, exam_unsure = ?, updated_at = ? WHERE course_id = ? AND exam_id = ?").run(
      questions, unsure, t, input.courseId, input.examId,
    );
  }
  if (input.grade !== undefined) {
    if (input.grade != null) checkGrade(input.grade);
    db.prepare("UPDATE exam_results SET grade = ?, graded_at = ?, updated_at = ? WHERE course_id = ? AND exam_id = ?").run(
      input.grade, input.grade != null ? t : null, t, input.courseId, input.examId,
    );
  }
  if (input.include !== undefined)
    db.prepare("UPDATE exam_results SET include_in_estimates = ?, updated_at = ? WHERE course_id = ? AND exam_id = ?").run(
      input.include ? 1 : 0, t, input.courseId, input.examId,
    );
  return { ok: true };
}

function results(db: DB) {
  return (db.prepare("SELECT * FROM exam_results ORDER BY completed_at").all() as unknown as ResultRow[]).map((r) => {
    const snapshot = JSON.parse(r.snapshot_json) as Snapshot;
    // Snapshots from before v0.8 lack mock confidence: work it out with the same cutoff (handed-in mocks don't change).
    const mocks = snapshot.mockConfidence ?? mockConfidenceBefore(db, r.course_id, r.exam_id, snapshot.cutoff);
    const questions = r.exam_questions == null ? null : Number(r.exam_questions);
    const unsure = r.exam_unsure == null ? null : Number(r.exam_unsure);
    return {
      courseId: r.course_id,
      examId: r.exam_id,
      completedAt: r.completed_at,
      grade: r.grade == null ? null : Number(r.grade),
      include: !!r.include_in_estimates,
      snapshot,
      questions,
      unsure,
      confidence: {
        unsureRate: questions != null && unsure != null ? unsure / questions : null,
        mockUnsureRate: mockUnsureRate(mocks),
        mockSure: mocks.sure,
        mockUnsure: mocks.unsure,
        prediction: confidencePrediction(questions, unsure, mocks),
      },
    };
  });
}

/** What the home screen and progress page show for a completed exam. */
function resultSummary(r: ReturnType<typeof results>[number]) {
  return { completedAt: r.completedAt, grade: r.grade, include: r.include, questions: r.questions, unsure: r.unsure, confidence: r.confidence };
}

/** The learning-curve points from one snapshot: x = hours per concept (earlier exams' share included), y = exam-day recall. */
export function curvePoints(s: Snapshot): CurvePoint[] {
  const pts = s.timeline.filter((t) => t.recall != null && s.concepts > 0);
  return pts.map((t) => ({ x: (s.priorHours + t.hours) / s.concepts, y: t.recall!, w: 1 / pts.length }));
}

/** Everything the estimate learns from: graded, included exams for calibration; every included one for the curve. */
export function buildModel(db: DB): Model & { examsInCurve: number } {
  const included = results(db).filter((r) => r.include);
  const graded: GradedExam[] = included
    .filter((r) => r.grade != null)
    .map((r) => ({ courseId: r.courseId, grade: r.grade!, recall: r.snapshot.recall, mock: r.snapshot.lastMock?.pct ?? null, recent: r.snapshot.recentAverage }));
  const withTimeline = included.filter((r) => curvePoints(r.snapshot).length);
  return { graded, predictor: choosePredictor(graded), curve: fitCurve(withTimeline.flatMap((r) => curvePoints(r.snapshot))), examsInCurve: withTimeline.length };
}

/** Study hours for an exam over the last 7 days, per day. */
function recentDailyHours(db: DB, courseId: string, examId: string) {
  const since = addDays(startOfDay(clock()), -6).getTime();
  return studyTimeByHour(db, courseId, examId)
    .filter((h) => hourStart(h.hour) >= since)
    .reduce((a, h) => a + (h.ms + h.loggedMs) / H, 0) / 7;
}

function estimateWithPace(db: DB, model: Model, courseId: string, examId: string, input: Parameters<typeof estimate>[1], daysLeft: number) {
  const e = estimate(model, input);
  if (e.status !== "hours") return e;
  const days = Math.max(1, daysLeft);
  return { ...e, perDay: e.hours / days, days, recentPerDay: recentDailyHours(db, courseId, examId) };
}

/** The home screen's data, with each exam's estimate. */
export function overviewWithEstimates(db: DB, changed: (courseId: string) => string[]) {
  const model = buildModel(db);
  const done = results(db);
  return overview(db, changed).map((c) => ({
    ...c,
    exams: c.exams.map((e) => ({
      ...e,
      result: (() => {
        const r = done.find((x) => x.courseId === c.id && x.examId === e.id);
        return r ? resultSummary(r) : null;
      })(),
      estimate: e.result
        ? null
        : estimateWithPace(
            db, model, c.id, e.id,
            { goal: e.goal, concepts: e.progress.concepts, courseId: c.id, now: { recall: e.progress.examRecall, mock: e.lastMock?.pct ?? null, recent: e.recentAverage?.pct ?? null } },
            e.daysLeft,
          ),
    })),
  }));
}

/** An exam's progress page, with its estimate (or, once complete, its result). */
export function progressWithEstimate(db: DB, courseId: string, examId: string) {
  const p = progressFor(db, courseId, examId);
  const result = results(db).find((r) => r.courseId === courseId && r.examId === examId) ?? null;
  const last = p.mocks[p.mocks.length - 1];
  const recent = recentAverage(recentSessions(db, courseId, examId));
  return {
    ...p,
    result: result && resultSummary(result),
    estimate: result
      ? null
      : estimateWithPace(
          db, buildModel(db), courseId, examId,
          { goal: p.goal, concepts: p.concepts, courseId, now: { recall: p.examRecall, mock: last?.pct ?? null, recent: recent?.pct ?? null } },
          p.daysLeft,
        ),
  };
}

/** The History and Statistics page: completed exams, and how the estimate is worked out. */
export function history(db: DB) {
  const model = buildModel(db);
  const names = new Map<string, Course>();
  const courseOf = (id: string) => {
    if (!names.has(id)) names.set(id, loadCourse(db, id));
    return names.get(id)!;
  };
  const exams = results(db).map((r) => {
    let course: Course | null = null;
    try {
      course = courseOf(r.courseId);
    } catch {
      /* a course that's no longer loaded: still listed */
    }
    const exam = course?.exams.find((e) => e.id === r.examId);
    const s = r.snapshot;
    const hours = s.hours.app + s.hours.breaks + s.hours.logged;
    return {
      courseId: r.courseId,
      courseName: course?.name ?? r.courseId,
      examId: r.examId,
      examName: exam?.name ?? r.examId,
      date: s.examDate,
      completedAt: r.completedAt,
      grade: r.grade,
      goal: goalFor(db, r.courseId, r.examId),
      include: r.include,
      predicted: { recall: s.recall, mock: s.lastMock?.pct ?? null, recent: s.recentAverage },
      hours: s.hours,
      totalHours: hours,
      concepts: s.concepts,
      carriedConcepts: s.carriedConcepts,
      priorHours: s.priorHours,
      hoursPerConcept: s.concepts ? (hours + s.priorHours) / s.concepts : null,
      questions: r.questions,
      unsure: r.unsure,
      confidence: r.confidence,
      curve: r.include ? curvePoints(s) : [],
    };
  });
  const graded = exams.filter((e) => e.grade != null);
  const withGoal = graded.filter((e) => e.goal != null);
  return {
    exams: exams.slice().reverse(), // newest first
    model: {
      graded: model.graded.length,
      predictor: model.predictor,
      calibration: PREDICTORS.map((p) => ({ predictor: p as Predictor, ...(calibrate(model.graded, p) ?? { n: 0, offset: null, spread: null, mae: null }) })),
      curve: model.curve,
      examsInCurve: model.examsInCurve,
    },
    // Graded exams with a confidence-based prediction: how well your mock accuracy carried over to the real thing.
    mockAccuracy: exams
      .filter((e) => e.grade != null && e.confidence.prediction)
      .map((e) => ({
        courseId: e.courseId, examId: e.examId, examName: e.examName, courseName: e.courseName,
        grade: e.grade!, predicted: e.confidence.prediction!.grade, unsureRate: e.confidence.unsureRate, mockUnsureRate: e.confidence.mockUnsureRate,
      }))
      .reverse(),
    totals: {
      exams: exams.length,
      hours: exams.reduce((a, e) => a + e.totalHours, 0),
      averageGrade: graded.length ? graded.reduce((a, e) => a + e.grade!, 0) / graded.length : null,
      averageVsGoal: withGoal.length ? withGoal.reduce((a, e) => a + (e.grade! - e.goal!), 0) / withGoal.length : null,
    },
  };
}
