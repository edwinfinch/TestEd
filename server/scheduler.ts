// Spaced retrieval: one FSRS card per concept (not per question), so a concept's memory is
// tracked whichever version of its question is shown. See PLAN.md §5.
import { createEmptyCard, fsrs, FSRS6_DEFAULT_DECAY, generatorParameters, Rating, State, type Card } from "ts-fsrs";
import type { Course, Exam } from "../shared/schema.ts";
import { isTestedIn } from "../shared/validate.ts";
import { addDays, clock, examDay, startOfDay } from "./clock.ts";
import { transaction, type DB } from "./db.ts";

export const TARGET_RECALL = 0.9;
const FINAL_WINDOW_DAYS = 4; // every concept gets a review in the last few days before its exam

const params = generatorParameters({
  request_retention: TARGET_RECALL,
  maximum_interval: 365,
  enable_fuzz: true,
  // No minute-level learning steps: a miss is re-asked later in the same session (a "second look"),
  // and FSRS schedules in whole days from there.
  enable_short_term: false,
});
const scheduler = fsrs(params);
const DECAY = params.w[20] ?? FSRS6_DEFAULT_DECAY;
const FACTOR = Math.pow(0.9, -1 / DECAY) - 1;

export type Grade = "again" | "hard" | "good";

/** The rating map (PLAN.md §5.2). */
export function gradeFor(correct: boolean, confidence: "sure" | "unsure" | null, selfGrade?: string | null): Grade {
  // Typed recall: your own grade against the model answer.
  if (selfGrade) return selfGrade === "got_it" ? "good" : selfGrade === "partial" ? "hard" : "again";
  if (!correct) return "again";
  return confidence === "sure" ? "good" : "hard";
}

const RATING = { again: Rating.Again, hard: Rating.Hard, good: Rating.Good } as const;

/** Probability of recalling the concept at `at` (FSRS-6 forgetting curve). 0 for never-seen concepts. */
export function recallAt(card: Card | null, at: Date): number {
  if (!card || card.state === State.New || !card.last_review || card.stability <= 0) return 0;
  const days = Math.max(0, (at.getTime() - new Date(card.last_review).getTime()) / 86_400_000);
  return Math.pow(1 + (FACTOR * days) / card.stability, -DECAY);
}

export function parseCard(json: string): Card {
  const c = JSON.parse(json);
  return { ...c, due: new Date(c.due), last_review: c.last_review ? new Date(c.last_review) : undefined };
}

/** The soonest exam (today or later) that tests this unit. */
export function nextExamFor(course: Course, unitId: string, at: Date): Exam | null {
  const unit = course.units.find((u) => u.id === unitId);
  if (!unit) return null;
  const today = startOfDay(at);
  return (
    course.exams
      .filter((e) => isTestedIn(e, unit) && examDay(e.date) >= today)
      .sort((a, b) => examDay(a.date).getTime() - examDay(b.date).getTime())[0] ?? null
  );
}

/**
 * Exam-date mode: if the next review would land on or after the day before the exam, pull it into
 * the final window (spread over its days) so every concept is reviewed shortly before the exam.
 * Reviews already inside the final window are scheduled normally.
 */
export function capForExam(due: Date, at: Date, exam: Exam | null): Date {
  if (!exam) return due;
  const examStart = examDay(exam.date);
  const windowStart = addDays(examStart, -FINAL_WINDOW_DAYS);
  const dayBefore = addDays(examStart, -1);
  if (at >= windowStart || due < dayBefore) return due;
  const pick = addDays(windowStart, Math.floor(Math.random() * (FINAL_WINDOW_DAYS - 1)));
  pick.setHours(at.getHours(), at.getMinutes());
  const earliest = addDays(at, 1);
  return pick > earliest ? pick : earliest;
}

export interface ReviewRow {
  concept_id: string;
  card_json: string;
  due: string;
  priority_boost: number;
}

export function loadReviewStates(db: DB, courseId: string): Map<string, { card: Card; boost: boolean }> {
  const rows = db.prepare("SELECT concept_id, card_json, priority_boost FROM review_state WHERE course_id = ?").all(courseId) as unknown as ReviewRow[];
  return new Map(rows.map((r) => [r.concept_id, { card: parseCard(r.card_json), boost: !!r.priority_boost }]));
}

/** Record one review of a concept and reschedule it. Returns the grade given. */
export function applyReview(
  db: DB,
  course: Course,
  conceptId: string,
  unitId: string,
  correct: boolean,
  confidence: "sure" | "unsure" | null,
  at: Date,
  selfGrade?: string | null,
): { grade: Grade; due: Date } {
  const row = db
    .prepare("SELECT card_json, priority_boost FROM review_state WHERE course_id = ? AND concept_id = ?")
    .get(course.id, conceptId) as { card_json: string; priority_boost: number } | undefined;
  const card = row ? parseCard(row.card_json) : createEmptyCard(at);
  const grade = gradeFor(correct, confidence, selfGrade);
  const next = scheduler.next(card, at, RATING[grade]).card;
  next.due = capForExam(next.due, at, nextExamFor(course, unitId, at));
  let boost = row?.priority_boost ?? 0;
  if (!correct && confidence === "sure") boost = 1;
  else if (correct && confidence === "sure") boost = 0;

  db.prepare(
    `INSERT INTO review_state (course_id, concept_id, card_json, due, stability, difficulty, state, reps, lapses, last_review, priority_boost)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (course_id, concept_id) DO UPDATE SET card_json = excluded.card_json, due = excluded.due,
       stability = excluded.stability, difficulty = excluded.difficulty, state = excluded.state, reps = excluded.reps,
       lapses = excluded.lapses, last_review = excluded.last_review, priority_boost = excluded.priority_boost`,
  ).run(
    course.id, conceptId, JSON.stringify(next), next.due.toISOString(), next.stability, next.difficulty,
    next.state, next.reps, next.lapses, next.last_review ? new Date(next.last_review).toISOString() : null, boost,
  );
  return { grade, due: next.due };
}

/**
 * Rebuild every card from the attempt history. Only the first answer to a concept in each session
 * counts as a review; second looks and repeat versions in the same session don't.
 */
export function rebuildReviewState(db: DB, courseId: string) {
  const row = db.prepare("SELECT config_json FROM courses WHERE id = ?").get(courseId) as { config_json: string } | undefined;
  if (!row) return 0;
  const course: Course = JSON.parse(row.config_json);
  const attempts = db
    .prepare(
      `SELECT a.id, a.session_id, a.concept_id, a.correct, a.confidence, a.self_grade, a.answered_at, a.is_retest, c.unit_id
       FROM attempts a JOIN concepts c ON c.course_id = a.course_id AND c.id = a.concept_id
       WHERE a.course_id = ? ORDER BY a.id`,
    )
    .all(courseId) as any[];
  db.prepare("DELETE FROM review_state WHERE course_id = ?").run(courseId);
  const seen = new Set<string>();
  let n = 0;
  for (const a of attempts) {
    const key = `${a.session_id}:${a.concept_id}`;
    if (a.is_retest || seen.has(key) || a.correct == null) continue;
    seen.add(key);
    const { grade } = applyReview(db, course, a.concept_id, a.unit_id, !!a.correct, a.confidence, new Date(a.answered_at), a.self_grade);
    db.prepare("UPDATE attempts SET rating = ? WHERE id = ?").run(grade, a.id);
    n++;
  }
  return n;
}

export interface ReplayAttempt {
  session_id: number;
  concept_id: string;
  correct: number | null;
  confidence: "sure" | "unsure" | null;
  self_grade: string | null;
  answered_at: string;
  is_retest: number;
}

/**
 * Replay answers into memory cards without touching the database, for "what did the model think on
 * day X?". Same rule as rebuildReviewState: the first answer to a concept in a session is its review.
 * Exam-date mode only moves due dates, which recall doesn't depend on, so it's left out.
 * `cards` is updated in place, so a caller can replay a day at a time.
 */
export function replayInto(cards: Map<string, Card>, seen: Set<string>, attempts: ReplayAttempt[]) {
  for (const a of attempts) {
    const key = `${a.session_id}:${a.concept_id}`;
    if (a.is_retest || seen.has(key) || a.correct == null) continue;
    seen.add(key);
    const at = new Date(a.answered_at);
    const card = cards.get(a.concept_id) ?? createEmptyCard(at);
    cards.set(a.concept_id, scheduler.next(card, at, RATING[gradeFor(!!a.correct, a.confidence, a.self_grade)]).card);
  }
}

/** On startup: build cards for any course that has answers but no review state yet (e.g. after upgrading). */
export function ensureReviewState(db: DB) {
  const courses = db
    .prepare(
      `SELECT DISTINCT a.course_id AS id FROM attempts a
       WHERE NOT EXISTS (SELECT 1 FROM review_state r WHERE r.course_id = a.course_id)`,
    )
    .all() as { id: string }[];
  return courses.map((c) => ({ courseId: c.id, reviews: transaction(db, () => rebuildReviewState(db, c.id)) }));
}

export { clock };
