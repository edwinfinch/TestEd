// Merging two copies of the database that split apart (studying on two computers).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setClock } from "../server/clock.ts";
import { openDb, type DB } from "../server/db.ts";
import { hooksFor, saveHook } from "../server/hooks.ts";
import { importCourse } from "../server/importer.ts";
import { mergeDatabases } from "../server/merge.ts";
import { answer, createSession, currentItem, flagQuestion, logStudy, setGoal } from "../server/sessions.ts";

afterEach(() => setClock(null));

function courseDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-merge-"));
  fs.mkdirSync(path.join(dir, "questions"));
  fs.writeFileSync(
    path.join(dir, "course.json"),
    JSON.stringify({
      id: "m", name: "M 101", materialsPath: dir,
      units: [{ id: "L1", kind: "lecture", number: 1, title: "One", source: "l1" }],
      exams: [{ id: "x", name: "Exam", date: "2030-03-15", units: ["L1"], contentMix: { lecture: 1 } }],
    }),
  );
  fs.writeFileSync(path.join(dir, "l1"), "l");
  const cs = Array.from({ length: 12 }, (_, i) => ({ id: `C${i}`, unit: "L1", name: `Idea ${i}` }));
  const qs = cs.flatMap((c) =>
    [1, 2].map((n) => ({
      id: `${c.id}.q${n}`, concept: c.id, format: "mcq", stem: `Q${n} on ${c.name}`, answer: "b", why: "w",
      options: [{ id: "a", text: "Alpha" }, { id: "b", text: "Bravo" }, { id: "c", text: "Charl" }],
      optionWhy: { a: "x", c: "y" }, sources: [{ unit: "L1", ref: "slide 1", role: "primary" }],
    })),
  );
  fs.writeFileSync(path.join(dir, "questions", "b.json"), JSON.stringify({ batch: "b", concepts: cs, questions: qs }));
  return dir;
}

function study(db: DB, start: Date, n: number, response = "b") {
  setClock(start);
  const { sessionId } = createSession(db, { courseId: "m", examId: "x", size: n, kind: "new" });
  let t = start.getTime();
  for (;;) {
    const cur = currentItem(db, sessionId);
    if (cur.done) break;
    t += 30_000;
    setClock(new Date(t));
    answer(db, sessionId, { questionId: cur.questionId, response, confidence: "sure" });
  }
  return sessionId;
}

const count = (db: DB, t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

test("merging two diverged copies keeps every answer once, in time order, and rebuilds the schedule", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-merge-db-"));
  const laptop = openDb(path.join(dir, "laptop.db"));
  assert.ok(importCourse(laptop, courseDir()).ok);
  study(laptop, new Date(2030, 1, 1, 9), 3); // shared history from before the copies split
  laptop.exec(`VACUUM INTO '${path.join(dir, "home.db")}'`);
  const home = openDb(path.join(dir, "home.db"));

  study(home, new Date(2030, 1, 3, 10), 4); // weekend at home
  saveHook(home, { courseId: "m", questionId: "C0.q1", scope: "concept", text: "Home hook" });
  setGoal(home, "m", "x", 0.85);
  setClock(new Date(2030, 1, 3, 11));
  logStudy(home, { courseId: "m", examId: "x", at: "2030-02-03T15:00:00Z", minutes: 40, note: "slides" });
  flagQuestion(home, { courseId: "m", questionId: "C1.q2", reason: "ambiguous", note: "two answers" });
  study(laptop, new Date(2030, 1, 4, 14), 4, "a"); // Monday on the laptop (all wrong)

  const before = { laptop: count(laptop, "attempts"), home: count(home, "attempts") };
  const shared = (laptop.prepare("SELECT COUNT(*) AS n FROM attempts a WHERE a.session_id = 1").get() as { n: number }).n;
  const r = mergeDatabases(laptop, home);
  assert.equal(r.sessionsShared, 1);
  assert.equal(r.sessionsAdded, 1);
  assert.equal(count(laptop, "sessions"), 3);
  assert.equal(count(laptop, "attempts"), before.laptop + before.home - shared);
  assert.equal(r.attemptsAdded, before.home - shared);

  // Ids follow time: sessions in start order, answers in answer order.
  const starts = (laptop.prepare("SELECT started_at FROM sessions ORDER BY id").all() as { started_at: string }[]).map((s) => s.started_at);
  assert.deepEqual(starts, [...starts].sort());
  const times = (laptop.prepare("SELECT answered_at FROM attempts ORDER BY id").all() as { answered_at: string }[]).map((a) => a.answered_at);
  assert.deepEqual(times, [...times].sort());
  // Every answer points at a session that exists.
  assert.equal((laptop.prepare("SELECT COUNT(*) AS n FROM attempts WHERE session_id NOT IN (SELECT id FROM sessions)").get() as { n: number }).n, 0);

  // The schedule knows about the weekend's answers too.
  const reviewed = (laptop.prepare("SELECT COUNT(*) AS n FROM review_state WHERE course_id = 'm'").get() as { n: number }).n;
  const concepts = (laptop.prepare("SELECT COUNT(DISTINCT concept_id) AS n FROM attempts WHERE is_retest = 0").get() as { n: number }).n;
  assert.equal(reviewed, concepts);
  assert.ok(r.reviewsReplayed.m >= concepts);

  // Hooks, goals and flags came across; the ambiguous flag holds its question back.
  assert.deepEqual(hooksFor(laptop, "m", "C0.q2").map((h) => h.text), ["Home hook"]);
  assert.equal((laptop.prepare("SELECT goal FROM exam_goals").get() as { goal: number }).goal, 0.85);
  assert.equal((laptop.prepare("SELECT status FROM questions WHERE id = 'C1.q2'").get() as { status: string }).status, "flagged");
  assert.equal(r.studyLogged, 1);
  assert.equal(count(laptop, "study_log"), 1);

  // Merging the same copy again changes nothing.
  const again = mergeDatabases(laptop, home);
  assert.equal(again.sessionsAdded, 0);
  assert.equal(again.attemptsAdded, 0);
  assert.equal(again.flagsAdded, 0);
  assert.equal(again.hooksAdded + again.hooksUpdated, 0);
  assert.equal(again.studyLogged, 0);
  assert.equal(count(laptop, "attempts"), before.laptop + before.home - shared);
});

test("a dry run reports without changing anything", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tested-merge-db-"));
  const a = openDb(path.join(dir, "a.db"));
  assert.ok(importCourse(a, courseDir()).ok);
  a.exec(`VACUUM INTO '${path.join(dir, "b.db")}'`);
  const b = openDb(path.join(dir, "b.db"));
  study(b, new Date(2030, 1, 3, 10), 3);
  const r = mergeDatabases(a, b, { dryRun: true });
  assert.ok(r.attemptsAdded > 0);
  assert.equal(count(a, "attempts"), 0);
  assert.equal(count(a, "sessions"), 0);
});
