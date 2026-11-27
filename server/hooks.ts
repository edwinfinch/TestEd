// Your own memory hooks: a note for a whole concept (shown with every version of its questions)
// or for one question only. Shown in the feedback after you answer, never before.
import { now, type DB } from "./db.ts";
import { UserError } from "./sessions.ts";

export interface MyHook {
  id: number;
  scope: "concept" | "question";
  text: string;
  updatedAt: string;
}

function conceptOf(db: DB, courseId: string, questionId: string): string {
  const r = db.prepare("SELECT concept_id FROM questions WHERE course_id = ? AND id = ?").get(courseId, questionId) as { concept_id: string } | undefined;
  if (!r) throw new UserError(`Unknown question ${questionId}`);
  return r.concept_id;
}

/** Hooks that apply to this question: its concept's hook first, then one for this question only. */
export function hooksFor(db: DB, courseId: string, questionId: string): MyHook[] {
  const conceptId = conceptOf(db, courseId, questionId);
  return (db
    .prepare(
      `SELECT id, question_id, text, updated_at FROM my_hooks
       WHERE course_id = ? AND concept_id = ? AND (question_id IS NULL OR question_id = ?)
       ORDER BY question_id IS NOT NULL, id`,
    )
    .all(courseId, conceptId, questionId) as { id: number; question_id: string | null; text: string; updated_at: string }[]).map((r) => ({
    id: Number(r.id),
    scope: r.question_id ? "question" : "concept",
    text: r.text,
    updatedAt: r.updated_at,
  }));
}

/** Save (or, with empty text, delete) the hook for this question's concept or for the question alone. */
export function saveHook(db: DB, input: { courseId: string; questionId: string; scope: "concept" | "question"; text: string }) {
  if (input.scope !== "concept" && input.scope !== "question") throw new UserError("Scope must be concept or question.");
  const conceptId = conceptOf(db, input.courseId, input.questionId);
  const qid = input.scope === "question" ? input.questionId : null;
  const text = input.text.trim();
  if (text.length > 2000) throw new UserError("Keep a memory hook under 2000 characters.");
  if (!text) {
    db.prepare("DELETE FROM my_hooks WHERE course_id = ? AND concept_id = ? AND IFNULL(question_id, '') = IFNULL(?, '')").run(input.courseId, conceptId, qid);
  } else {
    const t = now();
    db.prepare(
      `INSERT INTO my_hooks (course_id, concept_id, question_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (course_id, concept_id, IFNULL(question_id, '')) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
    ).run(input.courseId, conceptId, qid, text, t, t);
  }
  return hooksFor(db, input.courseId, input.questionId);
}
