// Coverage check: which slides, pages or sections of each unit's source have questions citing them,
// so gaps in the question bank are visible instead of taken on trust.
import fs from "node:fs";
import path from "node:path";
import { COURSES_DIR, type DB } from "./db.ts";
import { readManifest } from "../shared/sources.ts";
import type { Course, Exam, Source } from "../shared/schema.ts";
import { isTestedIn, unitSourcePath } from "../shared/validate.ts";

export interface Part {
  label: string; // "12" for slides/pages, the heading for sections
  mcq: number;
  recall: number;
  skipped?: string; // seeded deliberately without questions, and why (title slide, video, references…)
}

export interface UnitCoverage {
  unitId: string;
  title: string;
  kind: string;
  tested: boolean;
  mode: "slides" | "pages" | "sections" | "none";
  total: number | null; // slides/pages in the source file, when it can be counted
  parts: Part[];
  covered: number;
  uncovered: string[]; // labels with no questions and not deliberately skipped
  subsections: { label: string; mcq: number; recall: number }[]; // "p. 4 (Proximity)" → Proximity
}

const DASH = /[–—-]/;

/** "4–6, 9 and 12" → [4, 5, 6, 9, 12] */
export function parseNumbers(s: string): number[] {
  const out: number[] = [];
  for (const part of s.split(/,|\band\b|&/)) {
    const [a, b] = part.split(DASH).map((x) => parseInt(x.trim(), 10));
    if (!Number.isFinite(a)) continue;
    const end = Number.isFinite(b) && b >= a && b - a < 200 ? b : a;
    for (let n = a; n <= end; n++) out.push(n);
  }
  return out;
}

export interface ParsedRef {
  slides: number[];
  pages: number[];
  sections: string[];
  sub: string | null; // the parenthetical after a page ref
}

export function parseRef(ref: string): ParsedRef {
  const r: ParsedRef = { slides: [], pages: [], sections: [], sub: null };
  // A ref can name several places ("p. 1; p. 18", "slides 3, 7 and slide 12"): read them all.
  for (const m of ref.matchAll(/\bslides?\s+([\d\s,–—\-&]+(?:\s*and\s*[\d\s,–—\-]+)*)/gi)) r.slides.push(...parseNumbers(m[1]));
  for (const m of ref.matchAll(/\bpp?\.\s*([\d\s,–—\-]+)(?:\s*\(([^)]+)\))?/gi)) {
    r.pages.push(...parseNumbers(m[1]));
    r.sub ??= m[2]?.trim() ?? null;
  }
  for (const m of ref.matchAll(/section\s+["“]([^"”]+)["”]/gi)) r.sections.push(m[1].trim());
  return r;
}

const pageCountCache = new Map<string, { mtime: number; n: number | null }>();

/** Page count of a PDF without a PDF library: count page objects, falling back to the page tree's /Count. */
export function pdfPageCount(file: string): number | null {
  try {
    const { mtimeMs } = fs.statSync(file);
    const hit = pageCountCache.get(file);
    if (hit && hit.mtime === mtimeMs) return hit.n;
    const buf = fs.readFileSync(file).toString("latin1");
    let n: number | null = (buf.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length || null;
    if (!n) {
      const counts = [...buf.matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)/g)].map((m) => Number(m[1]));
      n = counts.length ? Math.max(...counts) : null;
    }
    pageCountCache.set(file, { mtime: mtimeMs, n });
    return n;
  } catch {
    return null;
  }
}

interface SeedingDetail {
  parts?: string[];
  skipped?: { ref: string; why: string }[];
}

export function coverageFor(db: DB, course: Course, exam: Exam): UnitCoverage[] {
  const units = course.units.filter((u) => exam.units.includes(u.id) && (u.status ?? "complete") !== "planned");
  const questions = db
    .prepare("SELECT format, sources_json FROM questions WHERE course_id = ? AND status = 'active'")
    .all(course.id) as { format: string; sources_json: string }[];
  const seedings = db
    .prepare("SELECT unit_id, coverage, detail_json FROM seedings WHERE course_id = ? ORDER BY seeded_at")
    .all(course.id) as { unit_id: string; coverage: string | null; detail_json: string | null }[];

  return units.map((u) => {
    const refs: { p: ParsedRef; format: string }[] = [];
    for (const q of questions)
      for (const s of JSON.parse(q.sources_json) as Source[]) if (s.unit === u.id) refs.push({ p: parseRef(s.ref), format: q.format });

    const seeds = seedings.filter((s) => s.unit_id === u.id);
    const details = seeds.map((s) => (s.detail_json ? (JSON.parse(s.detail_json) as SeedingDetail) : {}));
    const listedParts = [...new Set(details.flatMap((d) => d.parts ?? []))];
    const skipped = details.flatMap((d) => d.skipped ?? []);

    const nSlides = refs.filter((r) => r.p.slides.length).length;
    const nPages = refs.filter((r) => r.p.pages.length).length;
    const nSections = refs.filter((r) => r.p.sections.length).length;
    const mode: UnitCoverage["mode"] =
      listedParts.length ? "sections" : nSlides >= Math.max(nPages, nSections, 1) ? "slides" : nPages >= Math.max(nSections, 1) ? "pages" : nSections ? "sections" : "none";

    const bump = (map: Map<string, Part>, label: string, format: string) => {
      const p = map.get(label) ?? { label, mcq: 0, recall: 0 };
      format === "recall" ? p.recall++ : p.mcq++;
      map.set(label, p);
    };
    const parts = new Map<string, Part>();
    const subs = new Map<string, Part>();
    let total: number | null = null;

    if (mode === "slides" || mode === "pages") {
      const src = unitSourcePath(course, u);
      const fromSeeding = Math.max(0, ...seeds.flatMap((s) => (s.coverage?.match(/(?:slides?|pp?\.)\s*\d+\s*[–—-]\s*(\d+)/i) ?? []).slice(1).map(Number)));
      total = (src && src.toLowerCase().endsWith(".pdf") ? pdfPageCount(src) : null) ?? readManifest(path.join(COURSES_DIR, course.id))[u.id]?.pages ?? (fromSeeding || null);
      for (const { p, format } of refs) {
        for (const n of mode === "slides" ? p.slides : p.pages) bump(parts, String(n), format);
        if (p.sub) bump(subs, p.sub, format);
      }
      const maxCited = Math.max(0, ...[...parts.keys()].map(Number));
      const n = Math.max(total ?? 0, maxCited);
      const ordered = new Map<string, Part>();
      for (let i = 1; i <= n; i++) ordered.set(String(i), parts.get(String(i)) ?? { label: String(i), mcq: 0, recall: 0 });
      parts.clear();
      ordered.forEach((v, k) => parts.set(k, v));
      for (const s of skipped) for (const i of parseNumbers(s.ref.replace(/^\D+/, ""))) {
        const p = parts.get(String(i));
        if (p && !p.mcq && !p.recall) p.skipped = s.why;
      }
    } else if (mode === "sections") {
      for (const label of listedParts) parts.set(label, { label, mcq: 0, recall: 0 });
      for (const { p, format } of refs) for (const sec of p.sections) bump(parts, sec, format);
      for (const s of skipped) {
        const label = parseRef(s.ref).sections[0] ?? s.ref;
        const p = parts.get(label);
        if (p && !p.mcq && !p.recall) p.skipped = s.why;
        else if (!p) parts.set(label, { label, mcq: 0, recall: 0, skipped: s.why });
      }
    }

    const list = [...parts.values()];
    return {
      unitId: u.id,
      title: u.title,
      kind: u.kind,
      tested: isTestedIn(exam, u),
      mode,
      total,
      parts: list,
      covered: list.filter((p) => p.mcq + p.recall > 0).length,
      uncovered: list.filter((p) => p.mcq + p.recall === 0 && !p.skipped).map((p) => p.label),
      subsections: [...subs.values()].sort((a, b) => b.mcq + b.recall - (a.mcq + a.recall)),
    };
  });
}
