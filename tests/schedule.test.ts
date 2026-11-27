// Phase 2: spaced review across simulated days (PLAN.md §9 "done when").
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { addDays, setClock } from "../server/clock.ts";
import { openDb, type DB } from "../server/db.ts";
import { importCourse } from "../server/importer.ts";
import { capForExam, rebuildReviewState } from "../server/scheduler.ts";
import { answer, createSession, currentItem, examProgress, loadCourse } from "../server/sessions.ts";

const DAY0 = new Date(2030, 2, 1, 10, 0); // 1 March 2030, 10:00 local
const EXAM = "2030-03-15"; // 14 days later

function course(concepts = 20): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-sched-"));
  fs.mkdirSync(path.join(dir, "questions"));
  fs.writeFileSync(
    path.join(dir, "course.json"),
    JSON.stringify({
      id: "sched",
      name: "SCHED 101",
      materialsPath: dir,
      units: [
        { id: "L1", kind: "lecture", number: 1, title: "One", source: "x" },
        { id: "L2", kind: "lecture", number: 2, title: "Two", source: "x" },
      ],
      exams: [{ id: "t", name: "Test", date: EXAM, units: ["L1", "L2"], contentMix: { lecture: 1 } }],
      defaults: { newConceptsPerDay: 8 },
    }),
  );
  fs.writeFileSync(path.join(dir, "x"), "x");
  const cs = Array.from({ length: concepts }, (_, i) => ({ id: `C${i}`, unit: i % 2 ? "L2" : "L1", name: `Concept ${i}` }));
  const qs = cs.flatMap((c) =>
    [1, 2].map((n) => ({
      id: `${c.id}.q${n}`, concept: c.id, format: "mcq", angle: n === 1 ? "applied" : "definition",
      stem: `Q${n} on ${c.name}`, answer: "b", why: "w",
      options: [{ id: "a", text: "Alpha" }, { id: "b", text: "Bravo" }, { id: "c", text: "Charl" }],
      optionWhy: { a: "x", c: "y" }, sources: [{ unit: c.unit, ref: "1", role: "primary" }],
    })),
  );
  fs.writeFileSync(path.join(dir, "questions", "b.json"), JSON.stringify({ batch: "b", concepts: cs, questions: qs }));
  return dir;
}

function day(n: number, hour = 10) {
  const d = addDays(DAY0, n);
  d.setHours(hour);
  setClock(d);
  return d;
}

/** Answer a whole session. `wrong` lists concepts to miss (with Sure). Returns concepts in order. */
function play(db: DB, sessionId: number, wrong: Set<string> = new Set()) {
  const seen: string[] = [];
  for (;;) {
    const cur = currentItem(db, sessionId);
    if (cur.done) return seen;
    const concept = cur.questionId.split(".")[0];
    seen.push(concept);
    answer(db, sessionId, { questionId: cur.questionId, response: wrong.has(concept) && !seen.slice(0, -1).includes(concept) ? "a" : "b", confidence: "sure" });
  }
}

const start = (db: DB, size: number) => createSession(db, { courseId: "sched", examId: "t", size, kind: "daily" });

afterEach(() => setClock(null));

test("daily review over several days: new concepts paced, misses tomorrow, reviews when due", () => {
  const db = openDb(":memory:");
  importCourse(db, course());

  // Day 0: nothing seen. 20 unseen, 10 study days before the final window → pace 2/day, allowance 8.
  day(0);
  const s0 = start(db, 10);
  assert.deepEqual([s0.counts.new, s0.counts.due], [10, 0]); // 8 allowance + 2 more to fill the size you asked for
  play(db, s0.sessionId);

  // Miss one concept confidently in a second session the same day (it's "extra practice" by now).
  const s0b = start(db, 3);
  assert.equal(s0b.counts.due, 0);
  const second = currentItem(db, s0b.sessionId);
  if (second.done) throw new Error("empty");
  const target = second.questionId.split(".")[0];
  answer(db, s0b.sessionId, { questionId: second.questionId, response: "a", confidence: "sure" });

  // Day 1: the miss is due and first; nothing answered Good yesterday is due yet.
  day(1);
  const p1 = examProgress(db, loadCourse(db, "sched"), loadCourse(db, "sched").exams[0]);
  assert.equal(p1.dueNow, 1);
  const s1 = start(db, 12);
  assert.equal(s1.counts.due, 1);
  const order1 = play(db, s1.sessionId);
  assert.equal(order1[0], target);
  // All remaining unseen concepts come before any extra practice on things that aren't due.
  assert.equal(s1.counts.new, p1.unseen);
  assert.equal(s1.counts.extra, 12 - 1 - p1.unseen);

  // Day 4: day-0 concepts answered Good (first interval 2–3 days) are due now.
  day(4);
  const p4 = examProgress(db, loadCourse(db, "sched"), loadCourse(db, "sched").exams[0]);
  assert.equal(p4.unseen, 0);
  assert.ok(p4.dueNow >= 5, `expected several reviews due on day 4, got ${p4.dueNow}`);
  const s4 = start(db, 5);
  assert.equal(s4.counts.due, 5);
  assert.equal(s4.counts.new, 0);
});

test("exam-date mode: reviews that would land after the exam are pulled into the final window", () => {
  const exam = { id: "t", name: "T", date: EXAM, units: [], contentMix: {} };
  const reviewedDay5 = addDays(DAY0, 5);
  for (let i = 0; i < 30; i++) {
    const capped = capForExam(addDays(DAY0, 40), reviewedDay5, exam);
    // final window = 11–13 March (exam on the 15th, window starts 4 days before)
    assert.ok(capped >= new Date(2030, 2, 11) && capped < new Date(2030, 2, 14), capped.toString());
  }
  // A review that is already due before the window is untouched.
  assert.equal(capForExam(addDays(DAY0, 7), reviewedDay5, exam).getTime(), addDays(DAY0, 7).getTime());
  // Inside the final window, normal scheduling applies.
  assert.equal(capForExam(addDays(DAY0, 40), addDays(DAY0, 12), exam).getTime(), addDays(DAY0, 40).getTime());
});

test("every studied concept has a review scheduled before the exam", () => {
  const db = openDb(":memory:");
  importCourse(db, course(12));
  day(0);
  play(db, start(db, 12).sessionId);
  for (let d = 1; d <= 9; d++) {
    day(d);
    const s = start(db, 12);
    if (s.counts.due) play(db, s.sessionId);
  }
  const rows = db.prepare("SELECT concept_id, due FROM review_state").all() as { due: string }[];
  assert.equal(rows.length, 12);
  for (const r of rows) assert.ok(new Date(r.due) < new Date(2030, 2, 15), `due ${r.due} is after the exam`);
});

test("near the exam, daily review adds concepts at risk of being forgotten by exam day", () => {
  const db = openDb(":memory:");
  importCourse(db, course(10));
  day(0);
  play(db, start(db, 10).sessionId);
  day(10); // 5 days before the exam
  const s = start(db, 10);
  assert.ok(s.counts.atRisk + s.counts.due > 0);
});

test("replaying past answers rebuilds the same review state", () => {
  const db = openDb(":memory:");
  importCourse(db, course(6));
  day(0);
  play(db, start(db, 6).sessionId, new Set(["C0", "C1"]));
  const before = db.prepare("SELECT concept_id, reps, lapses, state, priority_boost FROM review_state ORDER BY concept_id").all();
  rebuildReviewState(db, "sched");
  const after = db.prepare("SELECT concept_id, reps, lapses, state, priority_boost FROM review_state ORDER BY concept_id").all();
  assert.deepEqual(after, before);
});

test("exam-day recall is weighted by the content mix, not by how many concepts each kind has", async () => {
  const { examProgress, loadCourse } = await import("../server/sessions.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-mix-"));
  fs.mkdirSync(path.join(dir, "questions"));
  fs.writeFileSync(path.join(dir, "x"), "x");
  fs.writeFileSync(path.join(dir, "course.json"), JSON.stringify({
    id: "mx", name: "MX", materialsPath: dir,
    units: [{ id: "L1", kind: "lecture", title: "L", source: "x" }, { id: "R1", kind: "reading", title: "R", source: "x" }],
    exams: [{ id: "t", name: "T", date: EXAM, units: ["L1", "R1"], contentMix: { lecture: 0.85, reading: 0.15 } }],
  }));
  // 1 lecture concept, 9 reading concepts; study only the lecture one.
  const cs = [{ id: "LC", unit: "L1", name: "L" }, ...Array.from({ length: 9 }, (_, i) => ({ id: `RC${i}`, unit: "R1", name: `R${i}` }))];
  const qs = cs.map((c) => ({ id: `${c.id}.q1`, concept: c.id, format: "mcq", stem: "s", answer: "b", why: "w",
    options: [{ id: "a", text: "Alpha" }, { id: "b", text: "Bravo" }], optionWhy: { a: "x" }, sources: [{ unit: c.unit, ref: "1", role: "primary" }] }));
  fs.writeFileSync(path.join(dir, "questions", "b.json"), JSON.stringify({ batch: "b", concepts: cs, questions: qs }));
  const db = openDb(":memory:");
  importCourse(db, dir);
  day(0);
  const s = createSession(db, { courseId: "mx", examId: "t", size: 1, kind: "focused", units: ["L1"] });
  play(db, s.sessionId);
  const course = loadCourse(db, "mx");
  const p = examProgress(db, course, course.exams[0]);
  const lectureRecall = p.examRecall! / 0.85; // readings are all unseen (0)
  assert.ok(lectureRecall > 0.3 && lectureRecall <= 1, `lecture share should dominate: ${p.examRecall}`);
  assert.ok(p.examRecall! > 0.2, "an unweighted mean would be ~1/10 of the lecture recall");
});
