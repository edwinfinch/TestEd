// Phase 3: typed recall, elaboration prompts, export and report.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { addDays, setClock } from "../server/clock.ts";
import { openDb, type DB } from "../server/db.ts";
import { importCourse } from "../server/importer.ts";
import { buildReport, exportTypedAnswers } from "../server/report.ts";
import { answer, createSession, currentItem, revealRecall, reviewAttempt, summary } from "../server/sessions.ts";
import { validateCourse } from "../shared/validate.ts";

const DAY0 = new Date(2030, 2, 1, 10, 0);
process.env.TESTED_EXPORTS = fs.mkdtempSync(path.join(os.tmpdir(), "tested-exports-"));

function course(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-recall-"));
  fs.mkdirSync(path.join(dir, "questions"));
  fs.writeFileSync(path.join(dir, "x"), "x");
  fs.writeFileSync(
    path.join(dir, "course.json"),
    JSON.stringify({
      id: "rc", name: "RC 101", materialsPath: dir,
      units: [{ id: "L1", kind: "lecture", number: 1, title: "One", source: "x" }],
      exams: [{ id: "t", name: "Test", date: "2030-03-15", units: ["L1"], contentMix: { lecture: 1 } }],
      defaults: { recallShare: 0.5 },
    }),
  );
  const cs = Array.from({ length: 6 }, (_, i) => ({ id: `C${i}`, unit: "L1", name: `Concept ${i}` }));
  const mcq = cs.flatMap((c) =>
    [1, 2].map((n) => ({
      id: `${c.id}.q${n}`, concept: c.id, format: "mcq", angle: "applied", stem: `Q${n} ${c.name}`, answer: "b", why: "w",
      options: [{ id: "a", text: "Alpha" }, { id: "b", text: "Bravo" }, { id: "c", text: "Charl" }],
      optionWhy: { a: "x", c: "y" }, sources: [{ unit: "L1", ref: "1", role: "primary" }],
    })),
  );
  const recall = cs.map((c) => ({
    id: `${c.id}.r1`, concept: c.id, format: "recall", angle: "explain",
    prompt: `Explain ${c.name} in your own words.`, modelAnswer: `${c.name} is explained like this.`,
    keyPoints: ["first idea", "second idea"], sources: [{ unit: "L1", ref: "2", role: "primary" }],
  }));
  fs.writeFileSync(path.join(dir, "questions", "a.json"), JSON.stringify({ batch: "a", concepts: cs, questions: mcq }));
  fs.writeFileSync(path.join(dir, "questions", "b.json"), JSON.stringify({ batch: "b", questions: recall }));
  return dir;
}

afterEach(() => setClock(null));

/** Answer the current item: MCQ right/wrong with confidence, or recall with a self-grade. */
function step(db: DB, id: number, mcq: { right: boolean; sure: boolean } = { right: true, sure: true }, grade: "missed" | "partial" | "got_it" = "got_it") {
  const cur = currentItem(db, id);
  if (cur.done) return null;
  if (cur.presented.format === "recall") {
    revealRecall(db, id, cur.questionId);
    return { cur, res: answer(db, id, { questionId: cur.questionId, response: { text: "my words", selfGrade: grade, keyPointsHit: [0] } }) };
  }
  return { cur, res: answer(db, id, { questionId: cur.questionId, response: mcq.right ? "b" : "a", confidence: mcq.sure ? "sure" : "unsure" }) };
}

test("recall batches validate against existing concepts, and bad references are caught", () => {
  const dir = course();
  assert.deepEqual(validateCourse(dir).errors, []);
  const b = JSON.parse(fs.readFileSync(path.join(dir, "questions", "b.json"), "utf8"));
  b.questions[0].connects = ["NOPE"];
  b.questions[1].keyPoints = ["only one"];
  fs.writeFileSync(path.join(dir, "questions", "b.json"), JSON.stringify(b));
  const msgs = validateCourse(dir).errors.map((e) => `${e.where}: ${e.message}`).join("\n");
  assert.match(msgs, /unknown concept "NOPE"/);
  assert.match(msgs, /keyPoints/);
});

test("a miss or an unsure answer queues an elaboration prompt on the same concept", () => {
  const db = openDb(":memory:");
  importCourse(db, course());
  setClock(DAY0);
  const s = createSession(db, { courseId: "rc", examId: "t", size: 6 });
  assert.equal(s.counts.recall, 0); // nothing seen yet → no typed questions in the plan
  const first = step(db, s.sessionId, { right: false, sure: true })!;
  assert.ok(first.res.format !== "recall" && first.res.elaborationQueued && first.res.retestQueued);
  const second = step(db, s.sessionId, { right: true, sure: false })!;
  assert.ok(second.res.format !== "recall" && second.res.elaborationQueued);

  const queue = JSON.parse((db.prepare("SELECT queue_json FROM sessions WHERE id = ?").get(s.sessionId) as any).queue_json);
  const elab = queue.filter((i: any) => i.elaboration);
  assert.deepEqual(elab.map((i: any) => i.conceptId).sort(), [first.cur.questionId.split(".")[0], second.cur.questionId.split(".")[0]].sort());

  // Play out the session; elaboration prompts are graded but don't move the schedule.
  let r;
  while ((r = step(db, s.sessionId, { right: true, sure: true }, "partial"))) void r;
  const typed = db.prepare("SELECT purpose, rating, self_grade FROM attempts WHERE format = 'recall'").all() as any[];
  assert.equal(typed.length, 2);
  for (const t of typed) assert.deepEqual([t.purpose, t.rating, t.self_grade], ["elaboration", null, "partial"]);
  const sum = summary(db, s.sessionId);
  assert.deepEqual(sum.typed, { total: 2, gotIt: 0, partial: 2, missed: 0 });
  assert.equal(sum.firstTry.total, 6); // the score counts first-try multiple choice only
});

test("on later days a share of questions are typed recall, and the self-grade drives the schedule", () => {
  const db = openDb(":memory:");
  importCourse(db, course());
  setClock(DAY0);
  const s0 = createSession(db, { courseId: "rc", examId: "t", size: 6 });
  while (step(db, s0.sessionId));
  setClock(addDays(DAY0, 6)); // everything due again
  const s1 = createSession(db, { courseId: "rc", examId: "t", size: 6 });
  assert.equal(s1.counts.recall, 3); // recallShare 0.5 of 6
  assert.match(s1.note, /3 typed/);
  let missedConcept = "";
  for (;;) {
    const cur = currentItem(db, s1.sessionId);
    if (cur.done) break;
    if (cur.presented.format === "recall" && !missedConcept) {
      missedConcept = cur.questionId.split(".")[0];
      answer(db, s1.sessionId, { questionId: cur.questionId, response: { text: "", selfGrade: "missed" } });
    } else step(db, s1.sessionId);
  }
  const row = db.prepare("SELECT rating FROM attempts WHERE session_id = ? AND question_id = ?").get(s1.sessionId, `${missedConcept}.r1`) as any;
  assert.equal(row.rating, "again");
  const due = new Date((db.prepare("SELECT due FROM review_state WHERE concept_id = ?").get(missedConcept) as any).due);
  assert.ok(due < addDays(DAY0, 8), "a missed typed answer is due again soon");

  // Looking back at a typed answer shows what you wrote and your grade.
  const att = db.prepare("SELECT id FROM attempts WHERE session_id = ? AND question_id = ?").get(s1.sessionId, `${missedConcept}.r1`) as any;
  const back = reviewAttempt(db, s1.sessionId, { after: att.id - 1 });
  assert.ok(back.found && back.result.format === "recall" && back.result.selfGrade === "missed");

  // Export and report.
  const ex = exportTypedAnswers(db, s1.sessionId);
  assert.equal(ex.count, 3);
  assert.match(ex.markdown, /\*\*My self-grade:\*\* Missed/);
  assert.match(ex.markdown, /\(left blank\)/);
  assert.ok(ex.file && fs.existsSync(ex.file));
  const report = buildReport(db, "rc", { unitId: "L1" });
  assert.match(report, /Typed answers graded missed or partial/);
  assert.match(report, new RegExp(`${missedConcept}\\.r1: missed`));
  assert.match(report, /Unit detail/);
});

test("recall answers need a self-grade", () => {
  const db = openDb(":memory:");
  importCourse(db, course());
  setClock(DAY0);
  const s0 = createSession(db, { courseId: "rc", examId: "t", size: 6 });
  step(db, s0.sessionId, { right: false, sure: false });
  for (;;) {
    const cur = currentItem(db, s0.sessionId);
    if (cur.done) break;
    if (cur.presented.format === "recall") {
      assert.throws(() => answer(db, s0.sessionId, { questionId: cur.questionId, response: { text: "x" } }), /Grade yourself/);
      return;
    }
    step(db, s0.sessionId);
  }
  assert.fail("no elaboration prompt appeared");
});
