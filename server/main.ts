// Local HTTP server: JSON API under /api, and the built web UI (web/dist) everywhere else.
import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { DEFAULT_DB_PATH, openDb, ROOT } from "./db.ts";
import { installAuth, LOGIN_ENABLED } from "./auth.ts";
import { changedSources, importAll, type ImportResult } from "./importer.ts";
import { ensureReviewState } from "./scheduler.ts";
import { exportTypedAnswers } from "./report.ts";
import { hooksFor, saveHook } from "./hooks.ts";
import { completeExam, history, overviewWithEstimates, progressWithEstimate, updateResult } from "./results.ts";
import { createMock, deleteStudyLog, discardMock, logStudy, mockPaper, pauseSession, recordBreak, setGoal, submitMock } from "./sessions.ts";
import { answer, revealRecall, createSession, currentItem, endSession, flagQuestion, reviewAttempt, summary, UserError } from "./sessions.ts";

const PORT = Number(process.env.PORT ?? 4317);
if (!process.env.TESTER_DB && fs.existsSync(path.join(ROOT, ".deploy.json"))) {
  const url = JSON.parse(fs.readFileSync(path.join(ROOT, ".deploy.json"), "utf8")).url ?? "the server";
  console.warn(`\n⚠  Your real study history is on ${url}. This local copy (data/tester.db) isn't it.`);
  console.warn("   To try changes with your real data, use: npm run dev:live\n");
}
const db = openDb(DEFAULT_DB_PATH);

let lastImport: { at: string; results: ImportResult[] } = { at: new Date().toISOString(), results: importAll(db) };
const describeImport = () => ({
  at: lastImport.at,
  results: lastImport.results.map((r) => ({
    courseId: r.courseId,
    ok: r.ok,
    errors: r.errors,
    warnings: r.warnings.length,
    changes: r.changes ?? null,
  })),
});
for (const r of ensureReviewState(db)) console.log(`[schedule] ${r.courseId}: built review state from ${r.reviews} past answers`);
for (const r of lastImport.results)
  console.log(`[import] ${r.courseId}: ${r.ok ? "ok" : `${r.errors.length} error(s) — run npm run validate`}`);

const app = new Hono();

app.onError((err, c) => {
  if (err instanceof UserError) return c.json({ error: err.message }, 400);
  console.error(err);
  return c.json({ error: LOGIN_ENABLED ? "Something went wrong on the server." : "Something went wrong on the server. Check the terminal for details." }, 500);
});

if (LOGIN_ENABLED) {
  installAuth(app, path.dirname(DEFAULT_DB_PATH));
  console.log("[auth] login required");
}

const id = (s: string) => {
  const n = Number(s);
  if (!Number.isInteger(n)) throw new UserError("Bad session ID");
  return n;
};

// Which build is running: written by npm run deploy; "local" when run from a checkout.
const appVersion = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "VERSION.json"), "utf8")) as { version: string; commit: string; deployedAt: string };
  } catch {
    return { version: `v${JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version} (local)`, commit: null, deployedAt: null };
  }
})();

app.get("/api/overview", (c) => c.json({ courses: overviewWithEstimates(db, (cid) => changedSources(db, cid)), import: describeImport(), app: appVersion }));

app.get("/api/progress/:course/:exam", (c) => c.json(progressWithEstimate(db, c.req.param("course"), c.req.param("exam"))));

app.post("/api/import", (c) => {
  lastImport = { at: new Date().toISOString(), results: importAll(db) };
  return c.json(describeImport());
});

app.post("/api/sessions", async (c) => {
  const body = await c.req.json();
  return c.json(
    createSession(db, {
      courseId: String(body.courseId),
      examId: String(body.examId),
      size: Number(body.size),
      kind: body.kind,
      units: Array.isArray(body.units) ? body.units.map(String) : undefined,
      minutes: body.minutes == null ? undefined : Number(body.minutes),
    }),
  );
});

app.get("/api/sessions/:id/current", (c) => c.json(currentItem(db, id(c.req.param("id")))));

app.post("/api/sessions/:id/answer", async (c) => {
  const body = await c.req.json();
  return c.json(
    answer(db, id(c.req.param("id")), {
      questionId: String(body.questionId),
      response: typeof body.response === "string" ? body.response : body.response,
      confidence: body.confidence ?? null,
      responseMs: typeof body.responseMs === "number" ? body.responseMs : undefined,
    }),
  );
});

app.get("/api/sessions/:id/reveal", (c) => c.json(revealRecall(db, id(c.req.param("id")), String(c.req.query("questionId") ?? ""))));

app.post("/api/sessions/:id/export", (c) => c.json(exportTypedAnswers(db, id(c.req.param("id")))));

app.get("/api/sessions/:id/review", (c) => {
  const num = (k: string) => {
    const v = c.req.query(k);
    return v != null && v !== "" ? Number(v) : undefined;
  };
  return c.json(reviewAttempt(db, id(c.req.param("id")), { before: num("before"), after: num("after") }));
});

app.post("/api/sessions/:id/pause", async (c) => {
  const body = await c.req.json();
  return c.json(pauseSession(db, id(c.req.param("id")), !!body.paused));
});

app.post("/api/sessions/:id/break", async (c) => {
  const body = await c.req.json();
  return c.json(recordBreak(db, id(c.req.param("id")), Number(body.ms)));
});

app.post("/api/study-log", async (c) => {
  const body = await c.req.json();
  return c.json(
    logStudy(db, {
      courseId: String(body.courseId),
      examId: String(body.examId),
      at: String(body.at),
      minutes: Number(body.minutes),
      note: typeof body.note === "string" ? body.note : undefined,
    }),
  );
});

app.delete("/api/study-log/:id", (c) => c.json(deleteStudyLog(db, id(c.req.param("id")))));

app.post("/api/sessions/:id/end", (c) => {
  endSession(db, id(c.req.param("id")));
  return c.json({ ok: true });
});

app.get("/api/sessions/:id/summary", (c) => c.json(summary(db, id(c.req.param("id")))));

app.post("/api/flags", async (c) => {
  const body = await c.req.json();
  flagQuestion(db, {
    courseId: String(body.courseId),
    questionId: String(body.questionId),
    attemptId: typeof body.attemptId === "number" ? body.attemptId : undefined,
    reason: String(body.reason),
    note: typeof body.note === "string" ? body.note : undefined,
  });
  return c.json({ ok: true });
});

app.post("/api/mocks", async (c) => {
  const body = await c.req.json();
  return c.json(createMock(db, String(body.courseId), String(body.examId), body.size == null ? undefined : Number(body.size)));
});

app.delete("/api/mocks/:id", (c) => {
  discardMock(db, id(c.req.param("id")));
  return c.json({ ok: true });
});

app.get("/api/mocks/:id", (c) => c.json(mockPaper(db, id(c.req.param("id")))));

app.post("/api/mocks/:id/submit", async (c) => {
  const body = await c.req.json();
  const answers = Array.isArray(body.answers) ? body.answers : [];
  return c.json(
    submitMock(
      db,
      id(c.req.param("id")),
      answers.map((a: any) => ({
        questionId: String(a.questionId),
        response: typeof a.response === "string" ? a.response : null,
        unsure: !!a.unsure,
        crossed: Array.isArray(a.crossed) ? a.crossed.map(String) : [],
      })),
    ),
  );
});

app.put("/api/goals", async (c) => {
  const body = await c.req.json();
  return c.json(setGoal(db, String(body.courseId), String(body.examId), body.goal == null ? null : Number(body.goal)));
});

// Completed exams: mark one complete (grade now or pending), then enter the grade or include/exclude it.
const gradeOf = (g: unknown) => (g == null || g === "" ? null : Number(g)); // grades and counts: null = not given
app.post("/api/results", async (c) => {
  const body = await c.req.json();
  return c.json(
    completeExam(db, { courseId: String(body.courseId), examId: String(body.examId), grade: gradeOf(body.grade), questions: gradeOf(body.questions), unsure: gradeOf(body.unsure) }),
  );
});

app.patch("/api/results", async (c) => {
  const body = await c.req.json();
  return c.json(
    updateResult(db, {
      courseId: String(body.courseId),
      examId: String(body.examId),
      grade: "grade" in body ? gradeOf(body.grade) : undefined,
      include: typeof body.include === "boolean" ? body.include : undefined,
      questions: "questions" in body ? gradeOf(body.questions) : undefined,
      unsure: "unsure" in body ? gradeOf(body.unsure) : undefined,
    }),
  );
});

app.get("/api/history", (c) => c.json(history(db)));

app.get("/api/hooks", (c) => c.json(hooksFor(db, String(c.req.query("course") ?? ""), String(c.req.query("question") ?? ""))));

app.post("/api/hooks", async (c) => {
  const body = await c.req.json();
  return c.json(saveHook(db, { courseId: String(body.courseId), questionId: String(body.questionId), scope: body.scope, text: String(body.text ?? "") }));
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

const dist = path.join(ROOT, "web", "dist");
if (fs.existsSync(dist)) {
  const root = path.relative(process.cwd(), dist) || ".";
  app.use("/*", serveStatic({ root }));
  app.get("*", serveStatic({ root, path: "index.html" }));
}

serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, () => {
  console.log(`TestEd running at http://localhost:${PORT}`);
});
