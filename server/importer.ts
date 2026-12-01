// Loads validated course folders into SQLite. JSON stays the source of truth for content;
// history (attempts, flags, sessions) lives only in the database and is never touched here.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Issue } from "../formats/types.ts";
import { unitSourcePath, validateCourse, type Stats } from "../shared/validate.ts";
import { readManifest } from "../shared/sources.ts";
import { COURSES_DIR, now, transaction, type DB } from "./db.ts";

export interface ImportResult {
  courseId: string;
  dir: string;
  ok: boolean;
  errors: Issue[];
  warnings: Issue[];
  stats?: Stats;
  changes?: {
    conceptsAdded: number;
    conceptsUpdated: number;
    conceptsRetired: number;
    questionsAdded: number;
    questionsUpdated: number;
    questionsRetired: number;
    flagsResolved: number;
    seedingsRecorded: number;
  };
}

export const sha = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

export function importCourse(db: DB, dir: string): ImportResult {
  const v = validateCourse(dir);
  const base = { courseId: v.loaded?.course.id ?? path.basename(dir), dir, errors: v.errors, warnings: v.warnings, stats: v.stats };
  if (v.errors.length || !v.loaded) return { ...base, ok: false };
  const { course, batches, concepts, questions } = v.loaded;
  const t = now();
  const changes = {
    conceptsAdded: 0, conceptsUpdated: 0, conceptsRetired: 0,
    questionsAdded: 0, questionsUpdated: 0, questionsRetired: 0,
    flagsResolved: 0, seedingsRecorded: 0,
  };

  transaction(db, () => {
    db.prepare(
      `INSERT INTO courses (id, name, materials_path, config_json, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, materials_path = excluded.materials_path,
         config_json = excluded.config_json, updated_at = excluded.updated_at`,
    ).run(course.id, course.name, course.materialsPath, JSON.stringify(course), t);

    const upUnit = db.prepare(
      `INSERT INTO units (course_id, id, kind, number, title, source, status) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (course_id, id) DO UPDATE SET kind = excluded.kind, number = excluded.number,
         title = excluded.title, source = excluded.source, status = excluded.status`,
    );
    for (const u of course.units)
      upUnit.run(course.id, u.id, u.kind, u.number ?? null, u.title, u.source ?? null, u.status ?? "complete");

    db.prepare("DELETE FROM exams WHERE course_id = ?").run(course.id);
    const insExam = db.prepare(
      `INSERT INTO exams (course_id, id, name, date, units_json, content_mix_json, supporting_json, unit_weights_json, format_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of course.exams)
      insExam.run(course.id, e.id, e.name, e.date, JSON.stringify(e.units), JSON.stringify(e.contentMix),
        JSON.stringify(e.supporting ?? []), JSON.stringify(e.unitWeights ?? {}), e.format ? JSON.stringify(e.format) : null);

    // ---- concepts ----
    const existingConcepts = new Map(
      (db.prepare("SELECT id, unit_id, name, summary, related_json, status FROM concepts WHERE course_id = ?").all(course.id) as any[]).map((r) => [r.id, r]),
    );
    const insConcept = db.prepare(
      `INSERT INTO concepts (course_id, id, unit_id, name, summary, related_json, status, batch, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    );
    const updConcept = db.prepare(
      `UPDATE concepts SET unit_id = ?, name = ?, summary = ?, related_json = ?, status = 'active', updated_at = ?
       WHERE course_id = ? AND id = ?`,
    );
    for (const { concept: c, batch } of concepts.values()) {
      const related = JSON.stringify(c.related ?? []);
      const prev = existingConcepts.get(c.id);
      if (!prev) {
        insConcept.run(course.id, c.id, c.unit, c.name, c.summary ?? null, related, batch, t, t);
        changes.conceptsAdded++;
      } else if (prev.unit_id !== c.unit || prev.name !== c.name || prev.summary !== (c.summary ?? null) || prev.related_json !== related || prev.status !== "active") {
        updConcept.run(c.unit, c.name, c.summary ?? null, related, t, course.id, c.id);
        changes.conceptsUpdated++;
      }
    }
    for (const [id, prev] of existingConcepts)
      if (!concepts.has(id) && prev.status !== "retired") {
        db.prepare("UPDATE concepts SET status = 'retired', updated_at = ? WHERE course_id = ? AND id = ?").run(t, course.id, id);
        changes.conceptsRetired++;
      }

    // ---- questions ----
    const existingQuestions = new Map(
      (db.prepare("SELECT id, content_hash, status FROM questions WHERE course_id = ?").all(course.id) as any[]).map((r) => [r.id, r]),
    );
    const insQ = db.prepare(
      `INSERT INTO questions (course_id, id, concept_id, format, angle, payload_json, primary_unit_id, sources_json,
         content_hash, batch, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    );
    const updQ = db.prepare(
      `UPDATE questions SET concept_id = ?, format = ?, angle = ?, payload_json = ?, primary_unit_id = ?, sources_json = ?,
         content_hash = ?, batch = ?, status = 'active', updated_at = ?
       WHERE course_id = ? AND id = ?`,
    );
    const resolveFlags = db.prepare(
      "UPDATE flags SET resolved_at = ? WHERE course_id = ? AND question_id = ? AND resolved_at IS NULL",
    );
    for (const { q, batch } of questions.values()) {
      const payload = JSON.stringify(q);
      const hash = sha(payload);
      const primary = q.sources.find((s: { role: string }) => s.role === "primary").unit;
      const prev = existingQuestions.get(q.id);
      if (!prev) {
        insQ.run(course.id, q.id, q.concept, q.format, q.angle ?? null, payload, primary, JSON.stringify(q.sources), hash, batch, t, t);
        changes.questionsAdded++;
      } else if (prev.content_hash !== hash || prev.status === "retired") {
        // Content changed (e.g. a flagged question was fixed): reactivate and close its open flags.
        updQ.run(q.concept, q.format, q.angle ?? null, payload, primary, JSON.stringify(q.sources), hash, batch, t, course.id, q.id);
        changes.flagsResolved += Number(resolveFlags.run(t, course.id, q.id).changes);
        changes.questionsUpdated++;
      }
    }
    for (const [id, prev] of existingQuestions)
      if (!questions.has(id) && prev.status !== "retired") {
        db.prepare("UPDATE questions SET status = 'retired', updated_at = ? WHERE course_id = ? AND id = ?").run(t, course.id, id);
        changes.questionsRetired++;
      }

    // ---- seedings & imports ----
    const insSeeding = db.prepare(
      `INSERT INTO seedings (course_id, unit_id, batch, source_hash, coverage, detail_json, seeded_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (course_id, unit_id, batch) DO UPDATE SET coverage = excluded.coverage, detail_json = excluded.detail_json
       WHERE coverage IS NOT excluded.coverage OR detail_json IS NOT excluded.detail_json`,
    );
    const upImport = db.prepare(
      `INSERT INTO imports (course_id, batch, file, question_count, imported_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (course_id, batch) DO UPDATE SET file = excluded.file, question_count = excluded.question_count`,
    );
    for (const { file, batch: b } of batches) {
      for (const s of b.seeding ?? []) {
        const unit = course.units.find((u) => u.id === s.unit)!;
        const src = unitSourcePath(course, unit);
        const hash = src && fs.existsSync(src) ? sha(fs.readFileSync(src)) : (readManifest(dir)[s.unit]?.sha ?? null);
        const detail = s.parts || s.skipped ? JSON.stringify({ parts: s.parts, skipped: s.skipped }) : null;
        changes.seedingsRecorded += Number(insSeeding.run(course.id, s.unit, b.batch, hash, s.coverage, detail, t).changes);
      }
      upImport.run(course.id, b.batch, file, b.questions?.length ?? 0, t);
    }
  });

  return { ...base, ok: true, changes };
}

export function importAll(db: DB, root = COURSES_DIR): ImportResult[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .map((d) => path.join(root, d))
    .filter((d) => fs.existsSync(path.join(d, "course.json")))
    .map((d) => importCourse(db, d));
}

/** Units whose source file changed since they were last seeded. */
export function changedSources(db: DB, courseId: string): string[] {
  const row = db.prepare("SELECT config_json FROM courses WHERE id = ?").get(courseId) as { config_json: string } | undefined;
  if (!row) return [];
  const course = JSON.parse(row.config_json);
  const latest = db
    .prepare(
      `SELECT unit_id, source_hash FROM seedings s WHERE course_id = ? AND seeded_at = (
         SELECT MAX(seeded_at) FROM seedings WHERE course_id = s.course_id AND unit_id = s.unit_id)`,
    )
    .all(courseId) as { unit_id: string; source_hash: string | null }[];
  const out: string[] = [];
  for (const { unit_id, source_hash } of latest) {
    const unit = course.units.find((u: { id: string }) => u.id === unit_id);
    const src = unit && unitSourcePath(course, unit);
    if (!src || !source_hash) continue;
    const current = fs.existsSync(src) ? sha(fs.readFileSync(src)) : readManifest(path.join(COURSES_DIR, courseId))[unit_id]?.sha;
    if (current && current !== source_hash) out.push(unit_id);
  }
  return out;
}
