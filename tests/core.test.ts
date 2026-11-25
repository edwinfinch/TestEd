import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { mcq } from "../formats/mcq.ts";
import { setClock } from "../server/clock.ts";
import { openDb } from "../server/db.ts";
import { importCourse } from "../server/importer.ts";
import { answer, apportion, createSession, currentItem, flagQuestion, overview, reviewAttempt, summary } from "../server/sessions.ts";
import { validateCourse } from "../shared/validate.ts";

// ---------- fixture: 5 lecture concepts, 2 reading concepts, 2 versions each, 75/25 mix ----------
function makeCourse(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tester-"));
  fs.mkdirSync(path.join(dir, "questions"));
  fs.writeFileSync(
    path.join(dir, "course.json"),
    JSON.stringify({
      id: "demo",
      name: "DEMO 101",
      materialsPath: dir,
      units: [
        { id: "L1", kind: "lecture", number: 1, title: "Intro", source: "l1.pdf" },
        { id: "R1", kind: "reading", number: 1, title: "Paper", source: "r1.pdf" },
        { id: "L2", kind: "lecture", number: 2, title: "Later", status: "planned" },
      ],
      exams: [{ id: "mid", name: "Midterm", date: "2030-01-01", units: ["L1", "R1", "L2"], contentMix: { lecture: 0.75, reading: 0.25 } }],
    }),
  );
  fs.writeFileSync(path.join(dir, "l1.pdf"), "v1");
  fs.writeFileSync(path.join(dir, "r1.pdf"), "r");
  const concepts = [
    ...["a", "b", "c", "d", "e"].map((x) => ({ id: `L1.${x}`, unit: "L1", name: `Lecture concept ${x}` })),
    ...["x", "y"].map((x) => ({ id: `R1.${x}`, unit: "R1", name: `Reading concept ${x}` })),
  ];
  const questions = concepts.flatMap((c) =>
    [1, 2].map((n) => ({
      id: `${c.id}.q${n}`,
      concept: c.id,
      format: "mcq",
      angle: n === 1 ? "applied" : "definition",
      stem: `Question ${n} about ${c.name}`,
      options: [
        { id: "a", text: "Alpha option" },
        { id: "b", text: "Bravo option" },
        { id: "c", text: "Charlie optn" },
        { id: "ac", combo: ["a", "c"] },
      ],
      answer: "b",
      why: "Because.",
      optionWhy: { a: "Not alpha.", c: "Not charlie." },
      sources: [{ unit: c.unit, ref: "slide 1", role: "primary" }],
    })),
  );
  fs.writeFileSync(
    path.join(dir, "questions", "b1.json"),
    JSON.stringify({ batch: "b1", seeding: [{ unit: "L1", coverage: "all" }], concepts, questions }),
  );
  return dir;
}

test("fixture validates cleanly", () => {
  const r = validateCourse(makeCourse());
  assert.deepEqual(r.errors, []);
  assert.equal(r.stats?.questions, 14);
});

test("validator catches broken references and bad mixes", () => {
  const dir = makeCourse();
  const course = JSON.parse(fs.readFileSync(path.join(dir, "course.json"), "utf8"));
  course.exams[0].contentMix = { lecture: 0.8, reading: 0.3 };
  fs.writeFileSync(path.join(dir, "course.json"), JSON.stringify(course));
  const b = JSON.parse(fs.readFileSync(path.join(dir, "questions", "b1.json"), "utf8"));
  b.questions[0].answer = "zz";
  b.questions[1].options[3].combo = ["a", "q"];
  b.questions[2].sources.push({ unit: "L1", ref: "x", role: "primary" });
  fs.writeFileSync(path.join(dir, "questions", "b1.json"), JSON.stringify(b));
  const msgs = validateCourse(dir).errors.map((e) => e.message).join("\n");
  assert.match(msgs, /adds up to 1\.100/);
  assert.match(msgs, /answer "zz"/);
  assert.match(msgs, /missing option "q"/);
  assert.match(msgs, /exactly one primary source/);
});

test("combination labels always match the shuffled letters", () => {
  const q = mcq.schema.parse({
    id: "t", concept: "c", format: "mcq", stem: "s", why: "w", answer: "ac",
    sources: [{ unit: "L1", ref: "1", role: "primary" }],
    options: [{ id: "a", text: "one" }, { id: "b", text: "two" }, { id: "c", text: "three" }, { id: "ac", combo: ["a", "c"] }, { id: "all", combo: "all" }],
  });
  for (let i = 0; i < 50; i++) {
    const p = mcq.present(q, Math.random);
    const letter = (id: string) => p.options.find((o) => o.id === id)!.letter;
    const expected = [letter("a"), letter("c")].sort().join(" and ") + " only";
    assert.equal(p.options.find((o) => o.id === "ac")!.text, expected);
    assert.deepEqual(p.options.slice(-2).map((o) => o.id), ["ac", "all"]); // combos stay last
  }
});

test("Roman-numeral statement options", () => {
  const q = mcq.schema.parse({
    id: "t", concept: "c", format: "mcq", stem: "Which are true?", why: "w", answer: "x",
    statements: ["s1", "s2", "s3"], sources: [{ unit: "L1", ref: "1", role: "primary" }],
    options: [{ id: "x", statements: [0, 2] }, { id: "y", statements: [0, 1, 2] }, { id: "z", statements: [1] }],
  });
  const texts = mcq.present(q, Math.random).options.map((o) => o.text).sort();
  assert.deepEqual(texts, ["I and III only", "I, II, and III", "II only"]);
});

test("apportion uses largest remainders", () => {
  assert.deepEqual(apportion({ lecture: 0.85, reading: 0.15 }, 40), { lecture: 34, reading: 6 });
  assert.deepEqual(apportion({ lecture: 0.75, reading: 0.25 }, 7), { lecture: 5, reading: 2 });
});

test("import, session mix, retest, summary, re-import, flags", () => {
  const dir = makeCourse();
  const db = openDb(":memory:");
  const first = importCourse(db, dir);
  assert.ok(first.ok, JSON.stringify(first.errors));
  assert.equal(first.changes?.questionsAdded, 14);
  assert.equal(first.changes?.seedingsRecorded, 1);

  // 75/25 mix of 8 → 6 lecture, 2 reading; no repeated question.
  const s = createSession(db, { courseId: "demo", examId: "mid", size: 8 });
  assert.equal(s.size, 8);
  const q = JSON.parse((db.prepare("SELECT queue_json FROM sessions WHERE id = ?").get(s.sessionId) as any).queue_json);
  assert.equal(q.filter((i: any) => i.unitId === "L1").length, 6);
  assert.equal(q.filter((i: any) => i.unitId === "R1").length, 2);
  assert.equal(new Set(q.map((i: any) => i.questionId)).size, 8);

  // Answer the first one wrong and sure → retest queued, confident miss in summary.
  const cur = currentItem(db, s.sessionId);
  assert.equal(cur.done, false);
  if (cur.done) return;
  const res = answer(db, s.sessionId, { questionId: cur.questionId, response: "a", confidence: "sure" });
  assert.equal(res.correct, false);
  if (res.format === "recall") throw new Error("expected multiple choice");
  assert.equal(res.chosenWhy, "Not alpha.");
  assert.ok(res.retestQueued);
  const q2 = JSON.parse((db.prepare("SELECT queue_json FROM sessions WHERE id = ?").get(s.sessionId) as any).queue_json);
  assert.equal(q2.length, 9);
  const retest = q2.find((i: any) => i.retest);
  assert.equal(retest.conceptId, q[0].conceptId);
  assert.notEqual(retest.questionId, cur.questionId); // different version

  // Answering out of turn is rejected.
  assert.throws(() => answer(db, s.sessionId, { questionId: cur.questionId, response: "b", confidence: "sure" }));

  const sum = summary(db, s.sessionId);
  assert.equal(sum.firstTry.total, 1);
  assert.equal(sum.missed[0].confidentMiss, true);
  assert.equal(sum.focus.length, 1);

  // The confident miss is rated Again, boosted, and due tomorrow; tomorrow's session puts it first.
  const st = db.prepare("SELECT due, priority_boost FROM review_state WHERE concept_id = ?").get(q[0].conceptId) as any;
  assert.equal(st.priority_boost, 1);
  assert.equal((db.prepare("SELECT rating FROM attempts WHERE id = ?").get(res.attemptId) as any).rating, "again");
  setClock(new Date(Date.now() + 86_400_000));
  const s2 = createSession(db, { courseId: "demo", examId: "mid", size: 4 });
  setClock(null);
  const q3 = JSON.parse((db.prepare("SELECT queue_json FROM sessions WHERE id = ?").get(s2.sessionId) as any).queue_json);
  assert.equal(q3[0].conceptId, q[0].conceptId);

  // Re-import with no changes changes nothing; a changed question is updated.
  assert.equal(importCourse(db, dir).changes?.questionsUpdated, 0);
  flagQuestion(db, { courseId: "demo", questionId: "L1.a.q1", reason: "wrong_key" });
  assert.equal((db.prepare("SELECT status FROM questions WHERE id = 'L1.a.q1'").get() as any).status, "flagged");
  const b = JSON.parse(fs.readFileSync(path.join(dir, "questions", "b1.json"), "utf8"));
  b.questions[0].why = "Fixed explanation.";
  fs.writeFileSync(path.join(dir, "questions", "b1.json"), JSON.stringify(b));
  const again = importCourse(db, dir);
  assert.equal(again.changes?.questionsUpdated, 1);
  assert.equal(again.changes?.flagsResolved, 1);
  assert.equal((db.prepare("SELECT status FROM questions WHERE id = 'L1.a.q1'").get() as any).status, "active");
});

test("size larger than the bank gives a shorter session with a note", () => {
  const db = openDb(":memory:");
  importCourse(db, makeCourse());
  const s = createSession(db, { courseId: "demo", examId: "mid", size: 40 });
  assert.equal(s.size, 14);
  assert.match(s.note ?? "", /Only 14 questions/);
});

test("looking back returns earlier answers exactly as given, and the home screen shows the last score", () => {
  const db = openDb(":memory:");
  importCourse(db, makeCourse());
  assert.equal(overview(db, () => [])[0].exams[0].lastSession, null);
  const s = createSession(db, { courseId: "demo", examId: "mid", size: 3 });
  assert.equal(reviewAttempt(db, s.sessionId, {}).found, false);

  const ids: number[] = [];
  for (const resp of ["b", "a"]) {
    const cur = currentItem(db, s.sessionId);
    if (cur.done) throw new Error("ended early");
    ids.push(answer(db, s.sessionId, { questionId: cur.questionId, response: resp, confidence: "unsure" }).attemptId);
  }
  const latest = reviewAttempt(db, s.sessionId, {});
  assert.ok(latest.found);
  if (!latest.found) return;
  assert.equal(latest.attemptId, ids[1]);
  assert.equal(latest.choice, "a");
  assert.equal(latest.position, 2);
  assert.equal(latest.result.correct, false);
  assert.ok(latest.hasEarlier);

  const earlier = reviewAttempt(db, s.sessionId, { before: ids[1] });
  assert.ok(earlier.found && earlier.attemptId === ids[0] && earlier.result.correct && !earlier.hasEarlier);
  assert.equal(reviewAttempt(db, s.sessionId, { before: ids[0] }).found, false);
  const later = reviewAttempt(db, s.sessionId, { after: ids[0] });
  assert.ok(later.found && later.attemptId === ids[1]);
  // Looking back changes nothing: the session is still on its third question.
  const cur = currentItem(db, s.sessionId);
  assert.ok(!cur.done && cur.position === 3);

  const last = overview(db, () => [])[0].exams[0].lastSession;
  assert.deepEqual([last?.correct, last?.total], [1, 2]);
});
