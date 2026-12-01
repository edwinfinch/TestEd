// Loads a course folder (course.json + questions/*.json) and checks it.
// Used by `npm run validate`, `npm run import`, and the server's import.
import { readManifest } from "./sources.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";
import { FORMATS } from "../formats/index.ts";
import type { Issue } from "../formats/types.ts";
import { BatchSchema, CourseSchema, KNOWN_ANGLES, QuestionBase, type Batch, type Concept, type Course, type Exam, type Unit } from "./schema.ts";

export interface LoadedQuestion {
  q: any; // parsed by its format's schema
  file: string;
  batch: string;
}
export interface LoadedCourse {
  dir: string;
  course: Course;
  batches: { file: string; batch: Batch }[];
  concepts: Map<string, { concept: Concept; file: string; batch: string }>;
  questions: Map<string, LoadedQuestion>;
}
export interface Stats {
  units: Record<string, { concepts: number; questions: number }>;
  concepts: number;
  questions: number;
  byFormat: Record<string, number>;
  byAngle: Record<string, number>;
  fiveOptionShare: number;
  comboCorrectShare: number;
  comboQuestions: number; // questions that offer a combination option
  comboCorrect: number; // …and how many of those have it as the answer
  conceptsWithOneVersion: string[];
  kindSplit: Record<string, number>; // share of tested-content questions per unit kind
}
export interface ValidationResult {
  loaded?: LoadedCourse;
  errors: Issue[];
  warnings: Issue[];
  stats?: Stats;
}

export const expandHome = (p: string) => (p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p);

export const isUrl = (s: string) => /^https?:\/\//i.test(s);

/** Local file for a unit's source, or null when it has none or it's a web page (a URL). */
export function unitSourcePath(course: Course, unit: Unit): string | null {
  if (!unit.source || isUrl(unit.source)) return null;
  return path.join(expandHome(course.materialsPath), unit.source);
}

/** Is this unit tested (rather than supporting-only) in this exam? */
export function isTestedIn(exam: Exam, unit: Unit): boolean {
  if (!exam.units.includes(unit.id)) return false;
  const supporting = exam.supporting ?? [];
  if (supporting.includes(unit.id)) return false;
  if ((exam.contentMix[unit.kind] ?? 0) <= 0) return false;
  return true;
}

function zodIssues(error: z.ZodError, where: string): Issue[] {
  return error.issues.map((i) => ({
    level: "error" as const,
    where: i.path.length ? `${where} → ${i.path.join(".")}` : where,
    message: i.message,
  }));
}

export function validateCourse(dir: string): ValidationResult {
  const issues: Issue[] = [];
  const err = (where: string, message: string) => issues.push({ level: "error", where, message });
  const warn = (where: string, message: string) => issues.push({ level: "warning", where, message });
  const done = (extra: Partial<ValidationResult> = {}): ValidationResult => ({
    errors: issues.filter((i) => i.level === "error"),
    warnings: issues.filter((i) => i.level === "warning"),
    ...extra,
  });

  // ---------- course.json ----------
  const coursePath = path.join(dir, "course.json");
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(coursePath, "utf8"));
  } catch (e) {
    err("course.json", `can't read: ${(e as Error).message}`);
    return done();
  }
  const parsedCourse = CourseSchema.safeParse(raw);
  if (!parsedCourse.success) {
    issues.push(...zodIssues(parsedCourse.error, "course.json"));
    return done();
  }
  const course = parsedCourse.data;
  const units = new Map<string, Unit>();
  for (const u of course.units) {
    if (units.has(u.id)) err("course.json", `unit "${u.id}" is listed twice`);
    units.set(u.id, u);
    const src = unitSourcePath(course, u);
    if (src && !fs.existsSync(src) && !readManifest(dir)[u.id]) warn(`course.json → unit ${u.id}`, `source file not found: ${src}`);
  }
  const kinds = new Set(course.units.map((u) => u.kind));
  const examIds = new Set<string>();
  for (const ex of course.exams) {
    const w = `course.json → exam ${ex.id}`;
    if (examIds.has(ex.id)) err(w, "exam ID is listed twice");
    examIds.add(ex.id);
    for (const uid of ex.units) if (!units.has(uid)) err(w, `unit "${uid}" isn't defined in "units"`);
    const sum = Object.values(ex.contentMix).reduce((a, b) => a + b, 0);
    if (Math.abs(sum - 1) > 0.001) err(w, `contentMix adds up to ${sum.toFixed(3)}, not 1`);
    for (const k of Object.keys(ex.contentMix))
      if (!kinds.has(k)) warn(w, `contentMix names kind "${k}", but no unit has that kind`);
    for (const s of ex.supporting ?? [])
      if (!kinds.has(s) && !units.has(s)) warn(w, `supporting entry "${s}" is neither a unit kind nor a unit ID`);
    for (const k of Object.keys(ex.unitWeights ?? {}))
      if (!units.has(k)) warn(w, `unitWeights names unknown unit "${k}"`);
  }

  // ---------- question batches ----------
  const qdir = path.join(dir, "questions");
  const files = fs.existsSync(qdir) ? fs.readdirSync(qdir).filter((f) => f.endsWith(".json")).sort() : [];
  const batches: LoadedCourse["batches"] = [];
  const concepts: LoadedCourse["concepts"] = new Map();
  const questions: LoadedCourse["questions"] = new Map();
  const batchIds = new Set<string>();
  const rawQuestions: { raw: unknown; file: string; batch: string; index: number }[] = [];

  for (const f of files) {
    const where = `questions/${f}`;
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(path.join(qdir, f), "utf8"));
    } catch (e) {
      err(where, `invalid JSON: ${(e as Error).message}`);
      continue;
    }
    const pb = BatchSchema.safeParse(data);
    if (!pb.success) {
      issues.push(...zodIssues(pb.error, where));
      continue;
    }
    const b = pb.data;
    if (batchIds.has(b.batch)) err(where, `batch ID "${b.batch}" is used by another file`);
    batchIds.add(b.batch);
    batches.push({ file: f, batch: b });
    for (const s of b.seeding ?? []) if (!units.has(s.unit)) err(where, `seeding names unknown unit "${s.unit}"`);
    for (const c of b.concepts ?? []) {
      const cw = `${where} → concept ${c.id}`;
      if (concepts.has(c.id)) err(cw, `concept ID already defined in ${concepts.get(c.id)!.file}`);
      else concepts.set(c.id, { concept: c, file: f, batch: b.batch });
      const u = units.get(c.unit);
      if (!u) err(cw, `unit "${c.unit}" isn't defined in course.json`);
      else if (u.status === "planned") warn(cw, `unit ${c.unit} is still "planned"; change its status once the content is released`);
    }
    (b.questions ?? []).forEach((rq, index) => rawQuestions.push({ raw: rq, file: f, batch: b.batch, index }));
  }

  for (const { concept: c, file } of concepts.values())
    for (const r of c.related ?? [])
      if (!concepts.has(r)) warn(`questions/${file} → concept ${c.id}`, `related concept "${r}" doesn't exist (yet)`);

  // Questions are parsed after all concepts are known, so a batch can add versions to an older concept.
  for (const { raw: rq, file, batch, index } of rawQuestions) {
    const id = (rq as { id?: unknown })?.id;
    const where = `questions/${file} → ${typeof id === "string" ? id : `question #${index + 1}`}`;
    const base = QuestionBase.safeParse(rq);
    if (!base.success) {
      issues.push(...zodIssues(base.error, where));
      continue;
    }
    const fmt = FORMATS[base.data.format];
    if (!fmt) {
      err(where, `unknown format "${base.data.format}" (known: ${Object.keys(FORMATS).join(", ")})`);
      continue;
    }
    const parsed = fmt.schema.safeParse(rq);
    if (!parsed.success) {
      issues.push(...zodIssues(parsed.error, where));
      continue;
    }
    const q = parsed.data;
    if (questions.has(q.id)) err(where, `question ID already used in ${questions.get(q.id)!.file}`);
    else questions.set(q.id, { q, file, batch });
    issues.push(...fmt.check(q, where));

    for (const cid of q.connects ?? [])
      if (!concepts.has(cid)) err(where, `connects to unknown concept "${cid}"`);
    const concept = concepts.get(q.concept)?.concept;
    if (!concept) err(where, `concept "${q.concept}" isn't defined in any batch`);
    if (q.angle && !(KNOWN_ANGLES as readonly string[]).includes(q.angle))
      warn(where, `unusual angle "${q.angle}" (known: ${KNOWN_ANGLES.join(", ")})`);

    const primaries = q.sources.filter((s: { role: string }) => s.role === "primary");
    if (primaries.length !== 1) err(where, `needs exactly one primary source (has ${primaries.length})`);
    for (const s of q.sources) if (!units.has(s.unit)) err(where, `source unit "${s.unit}" isn't defined in course.json`);
    const primary = primaries[0] ? units.get(primaries[0].unit) : undefined;
    if (primary && concept && primary.id !== concept.unit)
      warn(where, `primary source is ${primary.id}, but its concept belongs to ${concept.unit}`);
    if (primary) {
      const examsWithUnit = course.exams.filter((e) => e.units.includes(primary.id));
      if (examsWithUnit.length === 0) warn(where, `primary unit ${primary.id} isn't in any exam`);
      else if (!examsWithUnit.some((e) => isTestedIn(e, primary)))
        warn(where, `primary unit ${primary.id} is only supporting (not tested) in every exam that includes it`);
    }
  }

  // ---------- stats & coverage ----------
  const stats: Stats = {
    units: {},
    concepts: concepts.size,
    questions: questions.size,
    byFormat: {},
    byAngle: {},
    fiveOptionShare: 0,
    comboCorrectShare: 0,
    comboQuestions: 0,
    comboCorrect: 0,
    conceptsWithOneVersion: [],
    kindSplit: {},
  };
  const perConcept = new Map<string, number>();
  let mcqCount = 0, five = 0, comboCorrect = 0;
  for (const { q } of questions.values()) {
    stats.byFormat[q.format] = (stats.byFormat[q.format] ?? 0) + 1;
    if (q.angle) stats.byAngle[q.angle] = (stats.byAngle[q.angle] ?? 0) + 1;
    perConcept.set(q.concept, (perConcept.get(q.concept) ?? 0) + 1);
    if (q.format === "mcq") {
      mcqCount++;
      if (q.options.length === 5) five++;
      const ans = q.options.find((o: { id: string }) => o.id === q.answer);
      if (ans && "combo" in ans) comboCorrect++;
      if (q.options.some((o: object) => "combo" in o)) stats.comboQuestions++;
    }
    const pu = q.sources.find((s: { role: string }) => s.role === "primary")?.unit;
    const unit = pu ? units.get(pu) : undefined;
    if (unit) {
      stats.units[unit.id] ??= { concepts: 0, questions: 0 };
      stats.units[unit.id].questions++;
      stats.kindSplit[unit.kind] = (stats.kindSplit[unit.kind] ?? 0) + 1;
    }
  }
  for (const { concept } of concepts.values()) {
    stats.units[concept.unit] ??= { concepts: 0, questions: 0 };
    stats.units[concept.unit].concepts++;
    const n = perConcept.get(concept.id) ?? 0;
    if (n === 0) warn(`concept ${concept.id}`, "has no questions");
    else if (n === 1) stats.conceptsWithOneVersion.push(concept.id);
  }
  const totalSplit = Object.values(stats.kindSplit).reduce((a, b) => a + b, 0) || 1;
  for (const k of Object.keys(stats.kindSplit)) stats.kindSplit[k] = stats.kindSplit[k] / totalSplit;
  stats.fiveOptionShare = mcqCount ? five / mcqCount : 0;
  stats.comboCorrectShare = mcqCount ? comboCorrect / mcqCount : 0;
  stats.comboCorrect = comboCorrect;
  if (stats.comboQuestions >= 5 && comboCorrect / stats.comboQuestions > 0.65)
    warn("question bank", `a combination option is the answer in ${comboCorrect} of ${stats.comboQuestions} questions that offer one, so its presence gives the answer away; add combination options as traps too`);

  return done({ loaded: { dir, course, batches, concepts, questions }, stats });
}

export function formatReport(r: ValidationResult, label: string): string {
  const lines: string[] = [];
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  lines.push(`── ${label}`);
  if (r.stats) {
    const s = r.stats;
    lines.push(`   ${s.concepts} concepts · ${s.questions} questions · formats ${JSON.stringify(s.byFormat)}`);
    lines.push(`   per unit: ${Object.entries(s.units).map(([u, v]) => `${u} ${v.concepts}c/${v.questions}q`).join(", ") || "none"}`);
    lines.push(`   angles: ${Object.entries(s.byAngle).map(([a, n]) => `${a} ${n}`).join(", ") || "none"}`);
    lines.push(`   five-option ${pct(s.fiveOptionShare)} · combination option is the answer in ${s.comboCorrect} of ${s.comboQuestions} questions that offer one`);
    lines.push(`   primary-source split: ${Object.entries(s.kindSplit).map(([k, v]) => `${k} ${pct(v)}`).join(", ") || "none"}`);
    if (s.conceptsWithOneVersion.length)
      lines.push(`   only one version (aim for 2–4): ${s.conceptsWithOneVersion.join(", ")}`);
  }
  for (const e of r.errors) lines.push(`   ✗ ${e.where}: ${e.message}`);
  for (const w of r.warnings) lines.push(`   ⚠ ${w.where}: ${w.message}`);
  lines.push(r.errors.length ? `   ${r.errors.length} error(s) — fix before importing.` : `   OK (${r.warnings.length} warning(s)).`);
  return lines.join("\n");
}

/** Resolve a CLI argument (course ID, course folder, or a file inside it) to a course folder. */
export function resolveCourseDir(arg: string, coursesRoot: string): string {
  let p = path.resolve(arg);
  if (!fs.existsSync(p)) p = path.join(coursesRoot, arg);
  if (fs.existsSync(p) && fs.statSync(p).isFile()) p = path.dirname(p);
  while (p !== path.dirname(p) && !fs.existsSync(path.join(p, "course.json"))) p = path.dirname(p);
  if (!fs.existsSync(path.join(p, "course.json"))) throw new Error(`No course.json found for "${arg}"`);
  return p;
}
