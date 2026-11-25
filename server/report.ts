// Text outputs for Claude: the typed-answer export (for review in the Claude app) and the
// question-bank report (for top-ups). Both are plain Markdown/text so they paste cleanly.
import fs from "node:fs";
import path from "node:path";
import type { Course } from "../shared/schema.ts";
import { isTestedIn } from "../shared/validate.ts";
import { clock } from "./clock.ts";
import { ROOT, type DB } from "./db.ts";
import { changedSources } from "./importer.ts";
import { daysUntil, examProgress, loadCandidates, loadCourse, unitLabel, UserError } from "./sessions.ts";

export const EXPORTS_DIR = process.env.TESTED_EXPORTS ? path.resolve(process.env.TESTED_EXPORTS) : path.join(ROOT, "exports");

const GRADE_LABEL: Record<string, string> = { got_it: "Got it", partial: "Partial", missed: "Missed" };
const KIND_LABEL: Record<string, string> = { daily: "daily review", focused: "focused study", new: "new material", practice: "practice" };
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const quote = (s: string) => (s.trim() ? s.trim().split("\n").map((l) => `> ${l}`).join("\n") : "> *(left blank)*");

/** Every typed answer in a session, as Markdown to paste into the Claude app. Also saved under exports/. */
export function exportTypedAnswers(db: DB, sessionId: number, write = true) {
  const s = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as any;
  if (!s) throw new UserError(`Unknown session ${sessionId}`);
  const course = loadCourse(db, s.course_id);
  const exam = course.exams.find((e) => e.id === s.exam_id);
  const rows = db
    .prepare(
      `SELECT a.*, q.payload_json, c.name AS concept_name, u.kind, u.number, u.title
       FROM attempts a
       JOIN questions q ON q.course_id = a.course_id AND q.id = a.question_id
       JOIN concepts c ON c.course_id = a.course_id AND c.id = a.concept_id
       JOIN units u ON u.course_id = c.course_id AND u.id = c.unit_id
       WHERE a.session_id = ? AND a.format = 'recall' ORDER BY a.id`,
    )
    .all(sessionId) as any[];
  const date = new Date(s.started_at);
  const lines: string[] = [
    `# Typed answers: ${course.name}${exam ? `, ${exam.name}` : ""} · ${KIND_LABEL[s.kind] ?? s.kind}, ${ymd(date)}`,
    "",
    "Please review each answer against the model answer. For each one, tell me what I got right, what I missed or got wrong, " +
      "and one way to make my explanation deeper or more connected to other ideas in the course. Keep it short and specific.",
    "",
  ];
  rows.forEach((a, i) => {
    const q = JSON.parse(a.payload_json);
    const r = JSON.parse(a.response_json);
    const hit: number[] = r.keyPointsHit ?? [];
    const units = new Map(course.units.map((u) => [u.id, u]));
    const sources = (q.sources as { unit: string; ref: string; role: string }[])
      .map((src) => `${units.has(src.unit) ? unitLabel(units.get(src.unit)!) : src.unit}, ${src.ref}${src.role === "supporting" ? " (supporting)" : ""}`)
      .join("; ");
    lines.push(
      `## ${i + 1}. ${a.concept_name} · ${q.angle ?? "recall"}`,
      `*${unitLabel(a)}*${a.purpose === "elaboration" ? " · asked after a missed or unsure multiple-choice answer" : ""}`,
      "",
      `**Prompt:** ${q.prompt}`,
      "",
      "**My answer:**",
      quote(r.text ?? ""),
      "",
      `**Model answer:** ${q.modelAnswer}`,
      "",
      "**Key points** (✓ = I ticked it as covered):",
      ...q.keyPoints.map((k: string, j: number) => `- ${hit.includes(j) ? "✓" : "☐"} ${k}`),
      "",
      `**My self-grade:** ${GRADE_LABEL[a.self_grade] ?? a.self_grade}`,
      `**Source:** ${sources}`,
      "",
    );
  });
  const markdown = lines.join("\n");
  let file: string | null = null;
  if (write && rows.length) {
    const dir = path.join(EXPORTS_DIR, course.id);
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, `${ymd(date)}-session-${sessionId}.md`);
    fs.writeFileSync(file, markdown);
  }
  return { count: rows.length, markdown, file };
}

// ---------------------------------------------------------------------------------------------

export interface ReportOptions {
  examId?: string;
  unitId?: string;
  since?: string; // YYYY-MM-DD: limit answer-based sections to this date onward
}

/** A compact text report of the question bank and study history, for Claude to plan a top-up. */
export function buildReport(db: DB, courseId: string, opts: ReportOptions = {}): string {
  const course: Course = loadCourse(db, courseId);
  const at = clock();
  const since = opts.since ? new Date(opts.since + "T00:00") : new Date(0);
  const out: string[] = [];
  const pct = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(x * 100)}%`);
  const h = (t: string) => out.push("", `## ${t}`);

  out.push(`# TestEd report: ${course.name} (${course.id}) · ${ymd(at)}${opts.since ? ` · answers since ${opts.since}` : ""}`);

  // ---- exams ----
  h("Exams");
  const exams = course.exams.filter((e) => !opts.examId || e.id === opts.examId);
  for (const exam of exams) {
    const p = examProgress(db, course, exam, at, false);
    out.push(
      `- **${exam.name}** (${exam.id}), ${exam.date}, ${daysUntil(exam, at)} days: exam-day recall ${pct(p.examRecall)}${p.complete ? "" : " (seeded content only)"}, ` +
        `${p.seen}/${p.concepts} concepts seen, ${p.dueNow} due today, ${p.dueWeek} due within a week. Mix ${JSON.stringify(exam.contentMix)}` +
        (exam.supporting?.length ? `, supporting ${exam.supporting.join(", ")}` : ""),
    );
  }

  // ---- bank by unit ----
  h("Question bank by unit");
  const counts = db
    .prepare(
      `SELECT c.unit_id, COUNT(DISTINCT c.id) AS concepts,
         SUM(CASE WHEN q.format = 'mcq' THEN 1 ELSE 0 END) AS mcq,
         SUM(CASE WHEN q.format = 'recall' THEN 1 ELSE 0 END) AS recall
       FROM concepts c LEFT JOIN questions q ON q.course_id = c.course_id AND q.concept_id = c.id AND q.status = 'active'
       WHERE c.course_id = ? AND c.status = 'active' GROUP BY c.unit_id`,
    )
    .all(courseId) as { unit_id: string; concepts: number; mcq: number; recall: number }[];
  const byUnit = new Map(counts.map((r) => [r.unit_id, r]));
  const seeded = db.prepare("SELECT unit_id, coverage, seeded_at FROM seedings WHERE course_id = ? ORDER BY seeded_at").all(courseId) as any[];
  const changed = changedSources(db, courseId);
  out.push("| Unit | Status | Tested in | Concepts | MCQ | Recall | Seeded coverage |", "|---|---|---|---|---|---|---|");
  for (const u of course.units) {
    const r = byUnit.get(u.id);
    const testedIn = course.exams.filter((e) => isTestedIn(e, u)).map((e) => e.id).join(", ") || "supporting";
    const cov = seeded.filter((s) => s.unit_id === u.id).map((s) => s.coverage).join("; ") || "—";
    out.push(
      `| ${u.id} ${u.title} | ${u.status ?? "complete"}${changed.includes(u.id) ? " ⚠ source changed since seeding" : ""} | ${testedIn} | ${r?.concepts ?? 0} | ${r?.mcq ?? 0} | ${r?.recall ?? 0} | ${cov} |`,
    );
  }
  const notSeeded = course.units.filter((u) => (u.status ?? "complete") !== "planned" && !byUnit.has(u.id) && course.exams.some((e) => isTestedIn(e, u)));
  if (notSeeded.length) out.push("", `Released and tested but not seeded yet: ${notSeeded.map((u) => u.id).join(", ")}`);

  // ---- per exam: weakest, confident misses, memorised ----
  for (const exam of exams) {
    const cands = loadCandidates(db, course, exam, at).filter((c) => !opts.unitId || c.unitId === opts.unitId);
    const seen = cands.filter((c) => c.seen);
    h(`${exam.name}: confident misses (last review was a miss marked Sure)`);
    const boosted = seen.filter((c) => c.boost);
    out.push(boosted.length ? boosted.map((c) => `- ${c.conceptId}: ${c.name}`).join("\n") : "- none");

    h(`${exam.name}: weakest by predicted exam-day recall`);
    out.push(
      seen.length
        ? seen
            .slice()
            .sort((a, b) => a.recallAtExam - b.recallAtExam)
            .slice(0, 12)
            .map((c) => `- ${c.conceptId}: ${c.name} · ${pct(c.recallAtExam)} on exam day, ${pct(c.recallNow)} now`)
            .join("\n")
        : "- nothing studied yet",
    );

    h(`${exam.name}: needs new versions (every multiple-choice version shown 3+ times)`);
    const memorised = cands.filter((c) => c.questions.filter((q) => q.format === "mcq").every((q) => q.shown >= 3));
    out.push(memorised.length ? memorised.map((c) => `- ${c.conceptId} (${c.questions.filter((q) => q.format === "mcq").length} versions)`).join("\n") : "- none");

    const thin = cands.filter((c) => c.questions.filter((q) => q.format === "mcq").length < 2);
    const noRecall = cands.filter((c) => !c.questions.some((q) => q.format === "recall"));
    if (thin.length || noRecall.length) {
      h(`${exam.name}: gaps in the bank`);
      if (thin.length) out.push(`- Fewer than 2 multiple-choice versions: ${thin.map((c) => c.conceptId).join(", ")}`);
      if (noRecall.length) out.push(`- No typed-recall prompt: ${noRecall.map((c) => c.conceptId).join(", ")}`);
    }
  }

  // ---- typed answers ----
  h("Typed answers graded missed or partial");
  const typed = db
    .prepare(
      `SELECT a.concept_id, a.question_id, a.self_grade, a.answered_at FROM attempts a
       WHERE a.course_id = ? AND a.format = 'recall' AND a.self_grade IN ('missed', 'partial') AND a.answered_at >= ?
       ORDER BY a.answered_at DESC LIMIT 25`,
    )
    .all(courseId, since.toISOString()) as any[];
  out.push(typed.length ? typed.map((t) => `- ${t.question_id}: ${t.self_grade} (${t.answered_at.slice(0, 10)})`).join("\n") : "- none");

  // ---- accuracy by question (to spot bad questions) ----
  h("Multiple-choice questions most often missed (3+ answers)");
  const hard = db
    .prepare(
      `SELECT question_id, COUNT(*) AS n, SUM(correct) AS right,
         SUM(CASE WHEN correct = 0 AND confidence = 'sure' THEN 1 ELSE 0 END) AS sure_wrong
       FROM attempts WHERE course_id = ? AND format = 'mcq' AND answered_at >= ?
       GROUP BY question_id HAVING n >= 3 ORDER BY CAST(right AS REAL) / n ASC LIMIT 10`,
    )
    .all(courseId, since.toISOString()) as any[];
  out.push(
    hard.length
      ? hard.map((r) => `- ${r.question_id}: ${r.right}/${r.n} right${r.sure_wrong ? `, ${r.sure_wrong} wrong while sure` : ""}`).join("\n")
      : "- not enough answers yet",
  );

  // ---- flags ----
  h("Open flags");
  const flags = db
    .prepare("SELECT question_id, reason, note, created_at FROM flags WHERE course_id = ? AND resolved_at IS NULL ORDER BY created_at")
    .all(courseId) as any[];
  out.push(flags.length ? flags.map((f) => `- ${f.question_id}: ${f.reason}${f.note ? ` — "${f.note}"` : ""} (${f.created_at.slice(0, 10)})`).join("\n") : "- none");

  // ---- unit detail ----
  if (opts.unitId) {
    const unit = course.units.find((u) => u.id === opts.unitId);
    if (!unit) throw new UserError(`Unknown unit "${opts.unitId}"`);
    h(`Unit detail: ${unitLabel(unit)}`);
    const concepts = db
      .prepare("SELECT id, name, summary FROM concepts WHERE course_id = ? AND unit_id = ? AND status = 'active' ORDER BY id")
      .all(courseId, unit.id) as any[];
    const qs = db
      .prepare("SELECT id, concept_id, format, angle FROM questions WHERE course_id = ? AND status = 'active' AND concept_id IN (SELECT id FROM concepts WHERE course_id = ? AND unit_id = ?)")
      .all(courseId, courseId, unit.id) as any[];
    const stats = new Map(
      (db
        .prepare(`SELECT concept_id, COUNT(*) AS n, SUM(correct) AS right FROM attempts WHERE course_id = ? AND format = 'mcq' AND answered_at >= ? GROUP BY concept_id`)
        .all(courseId, since.toISOString()) as any[]).map((r) => [r.concept_id, r]),
    );
    for (const c of concepts) {
      const mine = qs.filter((q) => q.concept_id === c.id);
      const st = stats.get(c.id);
      const angles = (f: string) => mine.filter((q) => q.format === f).map((q) => q.angle ?? "?").join(", ") || "—";
      out.push(
        `- **${c.id}** ${c.name}: ${c.summary ?? ""}`,
        `  MCQ [${angles("mcq")}] · recall [${angles("recall")}]${st ? ` · answered ${st.n}×, ${st.right} right` : " · not answered yet"}`,
      );
    }
    out.push("", `Earlier seeding coverage: ${seeded.filter((s) => s.unit_id === unit.id).map((s) => `${s.coverage} (${s.seeded_at.slice(0, 10)})`).join("; ") || "none"}`);
  }

  return out.join("\n");
}
