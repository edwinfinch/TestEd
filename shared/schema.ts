// Schemas for the files Claude writes: courses/<id>/course.json and courses/<id>/questions/*.json.
// Format-specific question fields live in formats/<format>.ts.
import { z } from "zod";

export const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "IDs use letters, digits, '.', '_' and '-'");

export const UnitSchema = z
  .object({
    id: Id,
    kind: z.string().min(1), // lecture | reading | textbook | lab | … (open-ended)
    number: z.number().optional(),
    title: z.string().min(1),
    source: z.string().optional(), // a file relative to the course's materialsPath, or a web page URL
    status: z.enum(["planned", "partial", "complete"]).optional(),
  })
  .refine((u) => u.status === "planned" || !!u.source, {
    message: "a unit that isn't 'planned' needs a source file",
  });

export const ExamSchema = z.object({
  id: Id,
  name: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
  units: z.array(Id).min(1),
  contentMix: z.record(z.string(), z.number().min(0).max(1)),
  supporting: z.array(z.string()).optional(), // unit kinds or unit IDs that are studied but not tested
  unitWeights: z.record(z.string(), z.number().positive()).optional(),
  format: z
    .object({
      questions: z.number().int().positive(),
      formats: z.record(z.string(), z.number().min(0).max(1)).optional(),
      fiveOptionShare: z.number().min(0).max(1).optional(),
      minutes: z.number().int().positive().optional(), // time allowed; the mock exam shows a countdown
    })
    .optional(),
});

export const CourseSchema = z.object({
  id: Id,
  name: z.string().min(1),
  materialsPath: z.string().min(1),
  units: z.array(UnitSchema).min(1),
  exams: z.array(ExamSchema),
  defaults: z
    .object({
      recallShare: z.number().min(0).max(1).optional(),
      sessionSize: z.number().int().positive().optional(),
      newConceptsPerDay: z.number().int().positive().optional(),
    })
    .optional(),
});

export const SourceSchema = z.object({
  unit: Id,
  ref: z.string().min(1), // "slide 12", "slides 4–6", "section \"Tolerance\"", "Class, 2026-11-20"
  role: z.enum(["primary", "supporting"]),
});

export const ConceptSchema = z.object({
  id: Id,
  unit: Id,
  name: z.string().min(1),
  summary: z.string().optional(),
  related: z.array(Id).optional(),
});

// Fields every question has, whatever its format.
export const QuestionBase = z.object({
  id: Id,
  concept: Id,
  format: z.string().min(1),
  angle: z.string().optional(),
  sources: z.array(SourceSchema).min(1),
});

export const BatchSchema = z.object({
  batch: Id,
  // What this seeding pass covered, per unit. Recorded on import with the source file's fingerprint.
  // parts: every section of a section-based source (so the coverage check can list ones with no questions);
  // skipped: slides/sections deliberately left without questions (title slide, video, references…) and why.
  seeding: z
    .array(
      z.object({
        unit: Id,
        coverage: z.string().min(1),
        parts: z.array(z.string().min(1)).optional(),
        skipped: z.array(z.object({ ref: z.string().min(1), why: z.string().min(1) })).optional(),
      }),
    )
    .optional(),
  concepts: z.array(ConceptSchema).optional(),
  questions: z.array(z.unknown()).optional(), // parsed per format
});

export const KNOWN_ANGLES = [
  "applied",
  "definition",
  "study-variables",
  "study-stats",
  "which-section",
  "not-false",
  "compare",
  "requirement-vs-helpful",
  "criteria",
  "explain",
  "why",
  "connect",
  "example",
] as const;

export type Unit = z.infer<typeof UnitSchema>;
export type Exam = z.infer<typeof ExamSchema>;
export type Course = z.infer<typeof CourseSchema>;
export type Source = z.infer<typeof SourceSchema>;
export type Concept = z.infer<typeof ConceptSchema>;
export type Batch = z.infer<typeof BatchSchema>;
