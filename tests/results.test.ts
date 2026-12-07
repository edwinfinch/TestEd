// v0.7: completing exams (tests), their frozen snapshot, and the Estimated effort model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setClock } from "../server/clock.ts";
import { openDb, type DB } from "../server/db.ts";
import { calibrate, choosePredictor, confidencePrediction, courseCalibration, estimate, fitCurve, hoursFor, readinessAt, type GradedExam } from "../server/estimate.ts";
import { importCourse } from "../server/importer.ts";
import { mergeDatabases } from "../server/merge.ts";
import { buildModel, completeExam, history, overviewWithEstimates, progressWithEstimate, updateResult } from "../server/results.ts";
import { answer, createMock, createSession, currentItem, examProgress, loadCourse, logStudy, setGoal, submitMock } from "../server/sessions.ts";

afterEach(() => setClock(null));

// ---------- the model (pure) ----------

test("the learning curve fit recovers a known curve, and hoursFor inverts it", () => {
  const truth = { ceiling: 0.9, pace: 0.2, points: 0 };
  const pts = [0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.45, 0.6, 0.8].map((x) => ({ x, y: readinessAt(truth, x), w: 1 }));
  const c = fitCurve(pts)!;
  assert.ok(Math.abs(c.ceiling - 0.9) < 0.01, `ceiling ${c.ceiling}`);
  assert.ok(Math.abs(c.pace - 0.2) / 0.2 < 0.05, `pace ${c.pace}`);
  assert.ok(Math.abs(hoursFor(c, readinessAt(c, 0.3))! - 0.3) < 1e-9);
  assert.equal(hoursFor(c, c.ceiling), null); // at the ceiling more hours don't get there
  assert.equal(hoursFor(c, 0), 0);
  assert.equal(fitCurve(pts.slice(0, 2)), null); // too few points
});

const g = (grade: number, recall: number | null, mock: number | null = null, recent: number | null = null, courseId = "a"): GradedExam => ({ courseId, grade, recall, mock, recent });

test("calibration: the offset is the average gap, the spread falls back to ±8 points with one exam", () => {
  const one = calibrate([g(0.8, 0.85)], "recall")!;
  assert.ok(Math.abs(one.offset - -0.05) < 1e-9);
  assert.equal(one.spread, 0.08);
  const two = calibrate([g(0.8, 0.85), g(0.9, 0.85)], "recall")!;
  assert.ok(Math.abs(two.offset) < 1e-9);
  assert.ok(two.spread > 0.07 && two.spread < 0.071); // SD of -0.05, +0.05
  assert.equal(calibrate([g(0.8, 0.85)], "mock"), null);
});

test("the trusted predictor is recall until 2 graded exams, then the one closest to your grades", () => {
  assert.equal(choosePredictor([g(0.8, 0.6, 0.79)]), "recall");
  assert.equal(choosePredictor([g(0.8, 0.6, 0.79), g(0.7, 0.9, 0.71)]), "mock");
  // A predictor missing for one of the exams isn't eligible.
  assert.equal(choosePredictor([g(0.8, 0.6, 0.8), g(0.7, 0.9, null)]), "recall");
});

test("a course's own gaps count once it has 2 graded exams, pulled toward the shared offset", () => {
  const graded = [g(0.8, 0.8, null, null, "a"), g(0.8, 0.8, null, null, "a"), g(0.7, 0.8, null, null, "b"), g(0.7, 0.8, null, null, "b")];
  const shared = calibrate(graded, "recall")!.offset; // -0.05
  const b = courseCalibration(graded, "recall", "b")!.offset; // pulled halfway to -0.1
  assert.ok(Math.abs(shared - -0.05) < 1e-9);
  assert.ok(Math.abs(b - -0.075) < 1e-9);
  assert.ok(Math.abs(courseCalibration(graded.slice(0, 3), "recall", "b")!.offset - calibrate(graded.slice(0, 3), "recall")!.offset) < 1e-9); // 1 exam: shared only
});

test("the estimate: no data, no goal, on track, above the ceiling, and hours with a range", () => {
  const curve = { ceiling: 0.95, pace: 0.2, points: 10 };
  const model = { graded: [g(0.8, 0.8)], predictor: "recall" as const, curve };
  const input = { goal: 0.85, concepts: 100, courseId: "a", now: { recall: 0.6, mock: null, recent: null } };
  assert.equal(estimate({ ...model, graded: [] }, input).status, "no-data");
  assert.equal(estimate(model, { ...input, goal: null }).status, "no-goal");
  assert.equal(estimate(model, { ...input, now: { ...input.now, recall: 0.9 } }).status, "on-track");
  assert.equal(estimate(model, { ...input, goal: 0.97 }).status, "ceiling");
  const e = estimate(model, input);
  assert.equal(e.status, "hours");
  if (e.status !== "hours") return;
  // 0.6 → 0.85 on this curve: (h(0.85) − h(0.6)) × 100 concepts.
  const want = (hoursFor(curve, 0.85)! - hoursFor(curve, 0.6)!) * 100;
  assert.ok(Math.abs(e.hours - want) < 1e-9);
  assert.ok(e.low < e.hours && e.hours < e.high);
  assert.equal(e.confidence, "low");
  // A calibration offset moves the target: grades 5 points under recall → aim for 0.90 recall.
  const under = estimate({ ...model, graded: [g(0.75, 0.8)] }, input);
  assert.ok(under.status === "hours" && Math.abs(under.hours - (hoursFor(curve, 0.9)! - hoursFor(curve, 0.6)!) * 100) < 1e-9);
  assert.ok(under.status === "hours" && Math.abs(under.predictedGrade - 0.55) < 1e-9);
});

// ---------- completing exams (database) ----------

function courseDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-results-"));
  fs.mkdirSync(path.join(dir, "questions"));
  fs.writeFileSync(
    path.join(dir, "course.json"),
    JSON.stringify({
      id: "r", name: "R 101", materialsPath: dir,
      units: [
        { id: "L1", kind: "lecture", number: 1, title: "One", source: "l1" },
        { id: "L2", kind: "lecture", number: 2, title: "Two", source: "l1" },
      ],
      exams: [
        { id: "t1", name: "Test 1", date: "2030-03-01", units: ["L1"], contentMix: { lecture: 1 } },
        { id: "t2", name: "Test 2", date: "2030-03-20", units: ["L1", "L2"], contentMix: { lecture: 1 } }, // cumulative
      ],
    }),
  );
  fs.writeFileSync(path.join(dir, "l1"), "l");
  const cs = Array.from({ length: 16 }, (_, i) => ({ id: `C${i}`, unit: i < 8 ? "L1" : "L2", name: `Idea ${i}` }));
  const qs = cs.flatMap((c) =>
    [1, 2].map((n) => ({
      id: `${c.id}.q${n}`, concept: c.id, format: "mcq", stem: `Q${n} on ${c.name}`, answer: "b", why: "w",
      options: [{ id: "a", text: "Alpha" }, { id: "b", text: "Bravo" }, { id: "c", text: "Charl" }],
      optionWhy: { a: "x", c: "y" }, sources: [{ unit: c.unit, ref: "slide 1", role: "primary" }],
    })),
  );
  fs.writeFileSync(path.join(dir, "questions", "b.json"), JSON.stringify({ batch: "b", concepts: cs, questions: qs }));
  return dir;
}

function freshDb(): DB {
  const db = openDb(":memory:");
  assert.ok(importCourse(db, courseDir()).ok);
  return db;
}

function study(db: DB, examId: string, start: Date, n: number) {
  setClock(start);
  const { sessionId } = createSession(db, { courseId: "r", examId, size: n, kind: "daily" });
  let t = start.getTime();
  for (;;) {
    const cur = currentItem(db, sessionId);
    if (cur.done) break;
    t += 60_000;
    setClock(new Date(t));
    answer(db, sessionId, { questionId: cur.questionId, response: "b", confidence: "sure" });
  }
}

test("a completed exam takes no new sessions or mocks; its snapshot is frozen at the end of the exam date", () => {
  const a = freshDb();
  const b = freshDb();
  for (const db of [a, b]) {
    study(db, "t1", new Date(2030, 1, 25, 10), 4);
    study(db, "t1", new Date(2030, 1, 27, 10), 6);
  }
  // b studies again two days after the exam, before marking it complete: that's after the cutoff.
  study(b, "t1", new Date(2030, 2, 3, 10), 4);

  setClock(new Date(2030, 1, 28, 20)); // the evening before the exam: what the model shows going in
  const course = loadCourse(a, "r");
  const before = examProgress(a, course, course.exams[0], new Date(2030, 1, 28, 20), false).examRecall;

  setClock(new Date(2030, 2, 5, 9));
  const sa = completeExam(a, { courseId: "r", examId: "t1", grade: 0.82 }).snapshot;
  const sb = completeExam(b, { courseId: "r", examId: "t1", grade: null }).snapshot;
  assert.equal(sa.cutoff, new Date(2030, 2, 2).toISOString());
  assert.equal(sa.concepts, 8);
  assert.equal(sa.timeline.length, 2);
  assert.ok(sa.timeline[0].hours < sa.timeline[1].hours);
  assert.ok(sa.recall != null && Math.abs(sa.recall - before!) < 1e-9, `${sa.recall} vs ${before}`);
  // The later study doesn't leak in (the test clock ticks, so allow a millisecond's difference).
  assert.ok(Math.abs(sb.recall! - sa.recall!) < 1e-6);
  assert.ok(Math.abs(sb.hours.app - sa.hours.app) < 1e-4);
  assert.equal(sb.timeline.length, sa.timeline.length);
  assert.ok(sa.recentAverage != null);

  assert.throws(() => createSession(a, { courseId: "r", examId: "t1", size: 5, kind: "daily" }), /complete/);
  assert.throws(() => createMock(a, "r", "t1", 5), /complete/);
  assert.throws(() => completeExam(a, { courseId: "r", examId: "t1" }), /already/);
  // Test 2 covers the same lecture: its questions are still there for it.
  assert.ok(createSession(a, { courseId: "r", examId: "t2", size: 5, kind: "daily" }).sessionId > 0);
});

test("cumulative tests: carried-over concepts are credited with the hours already spent on them", () => {
  const db = freshDb();
  study(db, "t1", new Date(2030, 1, 25, 10), 8);
  setClock(new Date(2030, 1, 25, 18));
  logStudy(db, { courseId: "r", examId: "t1", at: new Date(2030, 1, 25, 17).toISOString(), minutes: 60 });
  setClock(new Date(2030, 2, 2, 9));
  completeExam(db, { courseId: "r", examId: "t1", grade: 0.8 });
  study(db, "t2", new Date(2030, 2, 10, 10), 8);
  study(db, "t2", new Date(2030, 2, 12, 10), 8);
  setClock(new Date(2030, 2, 21, 9));
  const s = completeExam(db, { courseId: "r", examId: "t2", grade: 0.75 }).snapshot;
  assert.equal(s.concepts, 16);
  assert.equal(s.carriedConcepts, 8);
  const t1 = history(db).exams.find((e) => e.examId === "t1")!;
  assert.ok(Math.abs(s.priorHours - t1.totalHours) < 1e-9, "all of Test 1's concepts are in Test 2, so all its hours carry over");
  assert.ok(t1.hours.logged === 1);
});

test("grades, the include toggle, history and the estimate on the home screen", () => {
  const db = freshDb();
  study(db, "t1", new Date(2030, 1, 20, 10), 3);
  study(db, "t1", new Date(2030, 1, 23, 10), 3);
  study(db, "t1", new Date(2030, 1, 26, 10), 3);
  setClock(new Date(2030, 2, 2, 9));
  setGoal(db, "r", "t2", 0.95);
  const home = () => overviewWithEstimates(db, () => [])[0].exams;
  assert.equal(home().find((e) => e.id === "t2")!.estimate!.status, "no-data");

  completeExam(db, { courseId: "r", examId: "t1", grade: null });
  assert.equal(home().find((e) => e.id === "t1")!.estimate, null); // completed: no estimate
  assert.equal(home().find((e) => e.id === "t1")!.result!.grade, null);
  assert.equal(buildModel(db).graded.length, 0); // pending grades don't calibrate anything

  updateResult(db, { courseId: "r", examId: "t1", grade: 0.78 });
  const m = buildModel(db);
  assert.equal(m.graded.length, 1);
  assert.ok(m.curve, "three study days are enough for a curve");
  const t2 = home().find((e) => e.id === "t2")!.estimate!;
  assert.ok(["hours", "ceiling"].includes(t2.status), t2.status);
  assert.ok(progressWithEstimate(db, "r", "t2").estimate);
  assert.equal(progressWithEstimate(db, "r", "t1").result!.grade, 0.78);

  updateResult(db, { courseId: "r", examId: "t1", include: false });
  assert.equal(buildModel(db).graded.length, 0);
  assert.equal(home().find((e) => e.id === "t2")!.estimate!.status, "no-data");
  const h = history(db);
  assert.equal(h.exams.length, 1);
  assert.equal(h.exams[0].include, false);
  assert.equal(h.totals.averageGrade, 0.78);
  assert.throws(() => updateResult(db, { courseId: "r", examId: "t1", grade: 1.2 }), /between/);
  assert.throws(() => updateResult(db, { courseId: "r", examId: "t2", grade: 0.5 }), /isn't marked complete/);
});

test("merging copies keeps the newer completed-exam record", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-results-merge-"));
  const a = openDb(path.join(dir, "a.db"));
  assert.ok(importCourse(a, courseDir()).ok);
  study(a, "t1", new Date(2030, 1, 25, 10), 3);
  a.exec(`VACUUM INTO '${path.join(dir, "b.db")}'`);
  const b = openDb(path.join(dir, "b.db"));
  setClock(new Date(2030, 2, 2, 9));
  completeExam(b, { courseId: "r", examId: "t1", grade: null });
  setClock(new Date(2030, 2, 9, 9));
  updateResult(b, { courseId: "r", examId: "t1", grade: 0.88 });
  const r = mergeDatabases(a, b);
  assert.equal(r.resultsUpdated, 1);
  assert.equal(history(a).exams[0].grade, 0.88);
  assert.equal(mergeDatabases(a, b).resultsUpdated, 0);
});

// ---------- v0.8: question counts and how sure you were ----------

test("a grade predicted from how sure you were, at your mock accuracy for sure and unsure answers", () => {
  const mocks = { sure: { correct: 48, total: 50 }, unsure: { correct: 6, total: 10 } }; // 96% sure, 60% unsure
  const p = confidencePrediction(40, 6, mocks)!;
  assert.ok(Math.abs(p.grade - (34 * 0.96 + 6 * 0.6) / 40) < 1e-12);
  assert.equal(p.sureAccuracy, 0.96);
  assert.equal(p.unsureAccuracy, 0.6);
  assert.ok(Math.abs(confidencePrediction(40, 0, { sure: mocks.sure, unsure: { correct: 0, total: 0 } })!.grade - 0.96) < 1e-12); // never unsure: fine
  assert.equal(confidencePrediction(40, 6, { sure: mocks.sure, unsure: { correct: 0, total: 0 } }), null); // unsure on the exam, never on a mock
  assert.equal(confidencePrediction(null, 6, mocks), null);
  assert.equal(confidencePrediction(40, null, mocks), null);
});

function handInMock(db: DB, at: Date, size: number, plan: (i: number) => { response: string; unsure: boolean }) {
  setClock(at);
  const { sessionId } = createMock(db, "r", "t1", size);
  const queue = JSON.parse((db.prepare("SELECT queue_json FROM sessions WHERE id = ?").get(sessionId) as { queue_json: string }).queue_json) as { questionId: string }[];
  setClock(new Date(at.getTime() + 20 * 60_000));
  submitMock(db, sessionId, queue.map((q, i) => ({ questionId: q.questionId, ...plan(i), crossed: [] })));
}

test("the exam's question and unsure counts: saved, checked, and turned into a predicted grade from your mocks", () => {
  const db = freshDb();
  study(db, "t1", new Date(2030, 1, 25, 10), 8);
  // Mock: 6 sure (5 right), 2 unsure (1 right) → sure 83%, unsure 50%.
  handInMock(db, new Date(2030, 1, 27, 10), 8, (i) => ({ response: i === 0 || i === 7 ? "a" : "b", unsure: i >= 6 }));
  // A mock after the cutoff doesn't count.
  study(db, "t1", new Date(2030, 1, 28, 9), 1);

  setClock(new Date(2030, 2, 1, 20));
  assert.throws(() => completeExam(db, { courseId: "r", examId: "t1", questions: 40, unsure: 41 }), /more questions/);
  assert.throws(() => completeExam(db, { courseId: "r", examId: "t1", unsure: 3 }), /how many questions/);
  const snap = completeExam(db, { courseId: "r", examId: "t1", questions: 40, unsure: 10 }).snapshot;
  assert.deepEqual(snap.mockConfidence, { sure: { correct: 5, total: 6 }, unsure: { correct: 1, total: 2 } });

  const home = overviewWithEstimates(db, () => [])[0].exams.find((e) => e.id === "t1")!;
  assert.equal(home.result!.questions, 40);
  assert.equal(home.result!.unsure, 10);
  assert.ok(Math.abs(home.result!.confidence.prediction!.grade - (30 * (5 / 6) + 10 * 0.5) / 40) < 1e-12);
  assert.equal(home.result!.confidence.unsureRate, 0.25);
  assert.equal(home.result!.confidence.mockUnsureRate, 0.25);

  // Counts can be changed later; the grade comes separately.
  updateResult(db, { courseId: "r", examId: "t1", unsure: 4 });
  assert.throws(() => updateResult(db, { courseId: "r", examId: "t1", questions: 3 }), /more questions/);
  assert.equal(history(db).mockAccuracy.length, 0); // no grade yet
  updateResult(db, { courseId: "r", examId: "t1", grade: 0.8 });
  const h = history(db);
  assert.equal(h.exams[0].unsure, 4);
  assert.equal(h.mockAccuracy.length, 1);
  assert.ok(Math.abs(h.mockAccuracy[0].predicted - (36 * (5 / 6) + 4 * 0.5) / 40) < 1e-12);
  assert.equal(buildModel(db).graded.length, 1); // the prediction never stands in for a real grade
});
