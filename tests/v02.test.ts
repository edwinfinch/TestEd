// v0.2: coverage check, mock exams, memory hooks, study time.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setClock } from "../server/clock.ts";
import { parseNumbers, parseRef } from "../server/coverage.ts";
import { openDb } from "../server/db.ts";
import { hooksFor, saveHook } from "../server/hooks.ts";
import { importCourse } from "../server/importer.ts";
import { answer, createMock, discardMock, MOCK_DEFAULT_SIZE, createSession, currentItem, mockPaper, overview, progressFor, setGoal, studyTime, studyTimeByHour, submitMock, pauseSession, recordBreak, logStudy, deleteStudyLog, endSession, BREAK_CAP_MS } from "../server/sessions.ts";

afterEach(() => setClock(null));

/** 20 lecture concepts (slides 1–20 of a 24-slide deck) and 5 reading concepts (sections), 2 versions each. */
function course(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-v02-"));
  fs.mkdirSync(path.join(dir, "questions"));
  fs.writeFileSync(
    path.join(dir, "course.json"),
    JSON.stringify({
      id: "v02",
      name: "V02 101",
      materialsPath: dir,
      units: [
        { id: "L1", kind: "lecture", number: 1, title: "One", source: "l1.pdf" },
        { id: "R1", kind: "reading", number: 1, title: "Read", source: "r1" },
      ],
      exams: [{ id: "x", name: "Exam", date: "2030-03-15", units: ["L1", "R1"], contentMix: { lecture: 0.8, reading: 0.2 }, format: { questions: 10 } }],
    }),
  );
  // A minimal "PDF": 24 page objects.
  fs.writeFileSync(path.join(dir, "l1.pdf"), "%PDF-1.4\n" + Array.from({ length: 24 }, (_, i) => `${i + 3} 0 obj << /Type /Page >> endobj`).join("\n") + "\n2 0 obj << /Type /Pages /Count 24 >> endobj");
  fs.writeFileSync(path.join(dir, "r1"), "r");
  const cs = [
    ...Array.from({ length: 20 }, (_, i) => ({ id: `L${i}`, unit: "L1", name: `Lecture idea ${i}`, ref: `slide ${i + 1}` })),
    ...["Alpha", "Beta", "Gamma", "Delta", "Alpha"].map((s, i) => ({ id: `R${i}`, unit: "R1", name: `Reading idea ${i}`, ref: `section "${s}"` })),
  ];
  const qs = cs.flatMap((c) =>
    [1, 2].map((n) => ({
      id: `${c.id}.q${n}`, concept: c.id, format: "mcq", stem: `Q${n} on ${c.name}`, answer: "b", why: "w",
      options: [{ id: "a", text: "Alpha" }, { id: "b", text: "Bravo" }, { id: "c", text: "Charl" }],
      optionWhy: { a: "x", c: "y" }, sources: [{ unit: c.unit, ref: c.ref, role: "primary" }],
    })),
  );
  fs.writeFileSync(
    path.join(dir, "questions", "b.json"),
    JSON.stringify({
      batch: "b",
      seeding: [
        { unit: "L1", coverage: "slides 1–24", skipped: [{ ref: "slide 21", why: "video" }] },
        { unit: "R1", coverage: "full", parts: ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"] },
      ],
      concepts: cs.map(({ ref, ...c }) => c),
      questions: qs,
    }),
  );
  return dir;
}

function setup() {
  const db = openDb(":memory:");
  const r = importCourse(db, course());
  assert.ok(r.ok, JSON.stringify(r.errors));
  return db;
}

test("source refs parse into slide, page and section numbers", () => {
  assert.deepEqual(parseNumbers("4–6, 9 and 12"), [4, 5, 6, 9, 12]);
  assert.deepEqual(parseRef("slides 4–6, 9").slides, [4, 5, 6, 9]);
  const p = parseRef("pp. 3–4 (Love and the Internet)");
  assert.deepEqual(p.pages, [3, 4]);
  assert.equal(p.sub, "Love and the Internet");
  assert.deepEqual(parseRef('section "The Question of Measurement"').sections, ["The Question of Measurement"]);
  assert.deepEqual(parseRef("p. 1 (Intro); p. 18").pages, [1, 18]);
});

test("coverage lists slides and sections without questions, minus ones skipped on purpose", () => {
  const db = setup();
  const cov = progressFor(db, "v02", "x").coverage;
  const l1 = cov.find((u) => u.unitId === "L1")!;
  assert.equal(l1.mode, "slides");
  assert.equal(l1.total, 24);
  assert.equal(l1.covered, 20);
  assert.deepEqual(l1.uncovered, ["22", "23", "24"]); // 21 was skipped on purpose
  assert.equal(l1.parts[20].skipped, "video");
  const r1 = cov.find((u) => u.unitId === "R1")!;
  assert.equal(r1.mode, "sections");
  assert.deepEqual(r1.uncovered, ["Epsilon"]);
  assert.equal(r1.parts.find((p) => p.label === "Alpha")!.mcq, 4);
});

test("a mock exam follows the paper size and content mix, and marking counts as reviews", () => {
  const db = setup();
  setClock(new Date(2030, 2, 1, 9, 0));
  const { sessionId, size } = createMock(db, "v02", "x", 10);
  assert.equal(size, 10);
  const paper = mockPaper(db, sessionId);
  assert.equal(paper.submitted, false);
  assert.equal(paper.items.filter((it) => it.unitId === "R1").length, 2); // 20% of 10
  assert.equal(new Set(paper.items.map((it) => it.questionId.split(".")[0])).size, 10); // one version per concept
  assert.equal(overview(db, () => [])[0].exams[0].openMockId, sessionId);

  setClock(new Date(2030, 2, 1, 9, 30));
  const answers = paper.items.map((it, i) => ({ questionId: it.questionId, response: i < 7 ? "b" : i < 9 ? "a" : null, unsure: i === 0 }));
  const marked = submitMock(db, sessionId, answers);
  assert.equal(marked.result!.correct, 7);
  assert.equal(marked.result!.blank, 1);
  assert.equal(marked.result!.unsure, 1);
  assert.ok(marked.result!.predictedExamRecall != null);
  assert.equal(marked.items[9].marked!.blank, true);
  assert.throws(() => submitMock(db, sessionId, answers), /already been submitted/);

  const reviews = db.prepare("SELECT COUNT(*) AS n FROM review_state WHERE course_id = 'v02' AND reps > 0").get() as { n: number };
  assert.equal(Number(reviews.n), 10);
  const ex = overview(db, () => [])[0].exams[0];
  assert.equal(ex.openMockId, null);
  assert.equal(ex.lastMock!.pct, 0.7);
  assert.equal(ex.lastSession, null); // mocks don't count as the last practice session
  assert.ok(Math.abs(studyTime(db, "v02", "x") - 30 * 60_000) < 1000); // whole sitting counts for a mock (the test clock ticks)
});

test("study time adds gaps between answers and caps long breaks at 5 minutes", () => {
  const db = setup();
  setClock(new Date(2030, 2, 1, 10, 0, 0));
  const { sessionId } = createSession(db, { courseId: "v02", examId: "x", size: 3, kind: "new" });
  const steps = [60_000, 30 * 60_000, 90_000]; // 1 min, a 30-min break (counts 5), 1.5 min
  let t = new Date(2030, 2, 1, 10, 0, 0).getTime();
  for (const gap of steps) {
    const cur = currentItem(db, sessionId);
    assert.equal(cur.done, false);
    if (cur.done) return;
    t += gap;
    setClock(new Date(t));
    answer(db, sessionId, { questionId: cur.questionId, response: "b", confidence: "sure" });
  }
  assert.ok(Math.abs(studyTime(db, "v02", "x") - (1 + 5 + 1.5) * 60_000) < 1000);
  // Per hour (UTC): the same total, split by the hour each answer landed in, oldest first.
  const hours = studyTimeByHour(db, "v02", "x");
  assert.ok(Math.abs(hours.reduce((a, h) => a + h.ms, 0) - (1 + 5 + 1.5) * 60_000) < 1000);
  assert.deepEqual(hours.map((h) => h.hour), [...hours.map((h) => h.hour)].sort());
  assert.match(hours[0].hour, /^\d{4}-\d{2}-\d{2}T\d{2}$/);
});

test("memory hooks: one per concept and one per question, empty text deletes", () => {
  const db = setup();
  assert.deepEqual(hooksFor(db, "v02", "L3.q1"), []);
  saveHook(db, { courseId: "v02", questionId: "L3.q1", scope: "concept", text: "  Concept cue " });
  saveHook(db, { courseId: "v02", questionId: "L3.q1", scope: "question", text: "Only q1" });
  saveHook(db, { courseId: "v02", questionId: "L3.q1", scope: "concept", text: "Concept cue v2" }); // update, not a duplicate
  assert.deepEqual(hooksFor(db, "v02", "L3.q1").map((h) => [h.scope, h.text]), [["concept", "Concept cue v2"], ["question", "Only q1"]]);
  // The other version of the concept sees the concept hook only.
  assert.deepEqual(hooksFor(db, "v02", "L3.q2").map((h) => h.scope), ["concept"]);
  saveHook(db, { courseId: "v02", questionId: "L3.q2", scope: "concept", text: "" });
  assert.deepEqual(hooksFor(db, "v02", "L3.q1").map((h) => h.scope), ["question"]);
});

test("typed recall items say how many key points the model answer has", () => {
  const dir = course();
  const b = JSON.parse(fs.readFileSync(path.join(dir, "questions", "b.json"), "utf8"));
  b.questions.push({ id: "L0.r1", concept: "L0", format: "recall", prompt: "Explain idea 0", modelAnswer: "Because.", keyPoints: ["one", "two", "three"], sources: [{ unit: "L1", ref: "slide 1", role: "primary" }] });
  fs.writeFileSync(path.join(dir, "questions", "b.json"), JSON.stringify(b));
  const db = openDb(":memory:");
  assert.ok(importCourse(db, dir).ok);
  const { sessionId } = createSession(db, { courseId: "v02", examId: "x", size: 1, kind: "new", units: ["L1"] });
  db.prepare("UPDATE sessions SET queue_json = ? WHERE id = ?").run(JSON.stringify([{ questionId: "L0.r1", conceptId: "L0", unitId: "L1", retest: false }]), sessionId);
  const cur = currentItem(db, sessionId);
  assert.ok(!cur.done && cur.keyPointCount === 3);
});

test("mock exams default to 50 questions, take a chosen length, and can be discarded until handed in", () => {
  const db = setup();
  assert.equal(MOCK_DEFAULT_SIZE, 50);
  assert.throws(() => createMock(db, "v02", "x", 0), /between 1 and 200/);
  const big = createMock(db, "v02", "x"); // 25 concepts × 2 versions: the bank runs out at 50
  assert.equal(big.size, 50);
  discardMock(db, big.sessionId);
  assert.throws(() => mockPaper(db, big.sessionId), /isn't a mock exam/);
  assert.equal(overview(db, () => [])[0].exams[0].openMockId, null);
  const small = createMock(db, "v02", "x", 5);
  assert.equal(small.size, 5);
  submitMock(db, small.sessionId, []);
  assert.throws(() => discardMock(db, small.sessionId), /handed in/);
});

// ---------- v0.3 ----------

test("a grade goal is saved per exam, validated, and shown beside the mock result", () => {
  const db = setup();
  assert.equal(overview(db, () => [])[0].exams[0].goal, null);
  assert.throws(() => setGoal(db, "v02", "x", 0), /between 1% and 100%/);
  assert.throws(() => setGoal(db, "v02", "x", 1.2), /between 1% and 100%/);
  assert.throws(() => setGoal(db, "v02", "nope", 0.8));
  setGoal(db, "v02", "x", 0.8);
  setGoal(db, "v02", "x", 0.85); // replaces
  assert.equal(overview(db, () => [])[0].exams[0].goal, 0.85);
  const { sessionId } = createMock(db, "v02", "x", 4);
  assert.equal(submitMock(db, sessionId, []).goal, 0.85);
  setGoal(db, "v02", "x", null);
  assert.equal(overview(db, () => [])[0].exams[0].goal, null);
});

test("the next mock defaults to the length you chose last time for that exam", () => {
  const db = setup();
  assert.equal(overview(db, () => [])[0].exams[0].mockDefaultSize, MOCK_DEFAULT_SIZE);
  const a = createMock(db, "v02", "x", 12);
  assert.equal(overview(db, () => [])[0].exams[0].mockDefaultSize, 12);
  discardMock(db, a.sessionId); // a discarded mock doesn't count
  assert.equal(overview(db, () => [])[0].exams[0].mockDefaultSize, MOCK_DEFAULT_SIZE);
  const b = createMock(db, "v02", "x", 60); // more than the bank holds: still remembers what you asked for
  submitMock(db, b.sessionId, []);
  assert.equal(overview(db, () => [])[0].exams[0].mockDefaultSize, 60);
});

test("options crossed out on a mock are kept on the marked paper", () => {
  const db = setup();
  const { sessionId } = createMock(db, "v02", "x", 3);
  const paper = mockPaper(db, sessionId);
  const [q1, q2] = paper.items;
  const marked = submitMock(db, sessionId, [
    { questionId: q1.questionId, response: "b", unsure: true, crossed: ["a", "c", "zzz", "a"] },
    { questionId: q2.questionId, response: "a", crossed: ["b"] },
  ]);
  assert.deepEqual(marked.items[0].marked!.crossed.sort(), ["a", "c"]); // unknown ids and repeats dropped
  assert.equal(marked.items[0].marked!.unsure, true);
  assert.deepEqual(marked.items[1].marked!.crossed, ["b"]);
  assert.deepEqual(marked.items[2].marked!.crossed, []);
  assert.deepEqual(mockPaper(db, sessionId).items[1].marked!.crossed, ["b"]); // survives a reload
});

test("timed study keeps serving questions until the time is up, then ends after the question on screen", () => {
  const db = setup();
  const t0 = new Date(2030, 2, 1, 10, 0, 0).getTime();
  setClock(new Date(t0));
  const s = createSession(db, { courseId: "v02", examId: "x", size: 0, kind: "daily", minutes: 10 });
  assert.equal(s.minutes, 10);
  let answered = 0;
  let t = t0;
  for (;;) {
    const cur = currentItem(db, s.sessionId);
    if (cur.done) break;
    assert.ok(cur.timer && cur.timer.minutes === 10);
    t += 9_000; // 9 s per question → about 67 questions in 10 minutes, more than the 25 concepts
    setClock(new Date(t));
    answer(db, s.sessionId, { questionId: cur.questionId, response: "b", confidence: "sure" });
    answered++;
    assert.ok(answered < 200, "the session should end");
  }
  // It ran past the first chunk of 20 and stopped at the time limit.
  assert.ok(answered > 25, `answered ${answered}`);
  assert.ok(t >= t0 + 10 * 60_000 && t < t0 + 10 * 60_000 + 9_000, "ended right after the limit");
  const row = db.prepare("SELECT ended_at FROM sessions WHERE id = ?").get(s.sessionId) as { ended_at: string | null };
  assert.ok(row.ended_at);
});

test("a timed session lets you finish the question on screen when time runs out", () => {
  const db = setup();
  const t0 = new Date(2030, 2, 1, 10, 0, 0).getTime();
  setClock(new Date(t0));
  const s = createSession(db, { courseId: "v02", examId: "x", size: 0, kind: "daily", minutes: 1 });
  const cur = currentItem(db, s.sessionId);
  assert.equal(cur.done, false);
  if (cur.done) return;
  setClock(new Date(t0 + 5 * 60_000)); // wandered off; came back after the limit
  const again = currentItem(db, s.sessionId);
  assert.equal(again.done, false); // the same question is still there to answer
  answer(db, s.sessionId, { questionId: cur.questionId, response: "b", confidence: "sure" });
  assert.equal(currentItem(db, s.sessionId).done, true);
  assert.throws(() => createSession(db, { courseId: "v02", examId: "x", size: 0, kind: "daily", minutes: 0 }));
});

test("the progress page lists every handed-in mock with its score and how long it took", () => {
  const db = setup();
  const t0 = new Date(2030, 2, 1, 10, 0, 0).getTime();
  const sit = (start: number, minutes: number, right: number) => {
    setClock(new Date(start));
    const m = createMock(db, "v02", "x", 10);
    const paper = mockPaper(db, m.sessionId);
    setClock(new Date(start + minutes * 60_000));
    submitMock(db, m.sessionId, paper.items.map((it, i) => ({ questionId: it.questionId, response: i < right ? "b" : "a" })));
    return m.sessionId;
  };
  sit(t0, 20, 6);
  sit(t0 + 86_400_000, 15, 8);
  setClock(new Date(t0 + 2 * 86_400_000));
  createMock(db, "v02", "x", 10); // started, not handed in: not listed
  const h = progressFor(db, "v02", "x").mocks;
  assert.equal(h.length, 2);
  assert.deepEqual(h.map((m) => [m.correct, m.total]), [[6, 10], [8, 10]]);
  assert.ok(Math.abs(h[0].durationMs - 20 * 60_000) < 1000);
  assert.ok(Math.abs(h[1].durationMs - 15 * 60_000) < 1000);
  assert.equal(h[1].pct, 0.8);
});

// ---------- v0.7 ----------

test("pausing a timed session stops its clock, pushes the end back, and isn't study time", () => {
  const db = setup();
  const t0 = new Date(2030, 2, 1, 10, 0, 0).getTime();
  setClock(new Date(t0));
  const s = createSession(db, { courseId: "v02", examId: "x", size: 0, kind: "daily", minutes: 10 });
  // A multiple-choice question first (the queue is random and may start with a typed prompt).
  db.prepare("UPDATE sessions SET queue_json = ? WHERE id = ?").run(JSON.stringify([{ questionId: "L0.q1", conceptId: "L0", unitId: "L1", retest: false }, { questionId: "L1.q1", conceptId: "L1", unitId: "L1", retest: false }, { questionId: "L2.q1", conceptId: "L2", unitId: "L1", retest: false }]), s.sessionId);
  let cur = currentItem(db, s.sessionId);
  assert.ok(!cur.done);
  if (cur.done) return;
  const endsAt = Date.parse(cur.timer!.endsAt);
  assert.throws(() => pauseSession(db, createSession(db, { courseId: "v02", examId: "x", size: 3 }).sessionId, true), /Only timed/);

  setClock(new Date(t0 + 60_000)); // 1 minute in, pause for 20 minutes
  pauseSession(db, s.sessionId, true);
  setClock(new Date(t0 + 21 * 60_000)); // past the original end: a paused clock doesn't run out
  cur = currentItem(db, s.sessionId);
  assert.ok(!cur.done && cur.timer!.pausedAt);
  assert.throws(() => answer(db, s.sessionId, { questionId: (cur as any).questionId, response: "b", confidence: "sure" }), /paused/);
  const r = pauseSession(db, s.sessionId, false);
  assert.ok(Math.abs(Date.parse(r.endsAt) - (endsAt + 20 * 60_000)) < 1000); // the test clock ticks
  assert.equal(r.pausedAt, null);

  setClock(new Date(t0 + 22 * 60_000)); // answer 1 minute after resuming
  answer(db, s.sessionId, { questionId: (cur as any).questionId, response: "b", confidence: "sure" });
  // 1 min before the pause + 1 min after; the 20-minute pause counts as nothing (not even the 5-minute cap).
  assert.ok(Math.abs(studyTime(db, "v02", "x") - 2 * 60_000) < 1000, `${studyTime(db, "v02", "x")}`);

  // Ending while paused closes the pause, so the open pause isn't counted either.
  pauseSession(db, s.sessionId, true);
  setClock(new Date(t0 + 40 * 60_000));
  endSession(db, s.sessionId);
  const st = JSON.parse((db.prepare("SELECT settings_json FROM sessions WHERE id = ?").get(s.sessionId) as any).settings_json);
  assert.equal(st.pausedAt, null);
  assert.equal(st.pauses.length, 2);
});

test("the break after a session counts as study time, capped and recorded once", () => {
  const db = setup();
  setClock(new Date(2030, 2, 1, 10, 0, 0));
  const { sessionId } = createSession(db, { courseId: "v02", examId: "x", size: 3 });
  assert.throws(() => recordBreak(db, sessionId, 120_000), /after the session ends/);
  endSession(db, sessionId);
  const before = studyTime(db, "v02", "x");
  recordBreak(db, sessionId, 120_000);
  assert.equal(studyTime(db, "v02", "x") - before, 120_000);
  recordBreak(db, sessionId, 60 * 60_000); // replaced, and capped
  assert.equal(studyTime(db, "v02", "x") - before, BREAK_CAP_MS);
  assert.throws(() => recordBreak(db, sessionId, 0), /needs a length/);
});

test("study time logged by hand adds to the exam's study time, by the hour it was logged for", () => {
  const db = setup();
  setClock(new Date(2030, 2, 5, 18, 0, 0));
  assert.throws(() => logStudy(db, { courseId: "v02", examId: "x", at: "2030-03-04T17:00:00Z", minutes: 0 }), /between 1 minute/);
  assert.throws(() => logStudy(db, { courseId: "v02", examId: "x", at: "2030-03-09T17:00:00Z", minutes: 30 }), /future/);
  assert.throws(() => logStudy(db, { courseId: "v02", examId: "nope", at: "2030-03-04T17:00:00Z", minutes: 30 }));
  logStudy(db, { courseId: "v02", examId: "x", at: "2030-03-04T17:00:00Z", minutes: 45, note: "  Re-read chapter 14  " });
  const list = logStudy(db, { courseId: "v02", examId: "x", at: "2030-03-05T17:00:00Z", minutes: 30 });
  assert.equal(list.length, 2);
  assert.equal(list[1].note, "Re-read chapter 14");
  assert.equal(studyTime(db, "v02", "x"), 75 * 60_000);
  const hours = studyTimeByHour(db, "v02", "x");
  assert.deepEqual(hours.map((h) => [h.hour, h.loggedMs, h.ms]), [["2030-03-04T17", 45 * 60_000, 0], ["2030-03-05T17", 30 * 60_000, 0]]);
  assert.equal(progressFor(db, "v02", "x").studyLog.length, 2);
  assert.equal(deleteStudyLog(db, list[0].id).length, 1);
  assert.throws(() => deleteStudyLog(db, list[0].id), /already gone/);
  assert.equal(studyTime(db, "v02", "x"), 45 * 60_000);
});
