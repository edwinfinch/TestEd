// Typed recall: you write an answer in your own words, then compare it with a model answer and its
// key points and grade yourself (missed / partial / got it). This is the elaboration format:
// explain it, ask why, connect it to another concept, or give your own example.
import { z } from "zod";
import { Id, QuestionBase } from "../shared/schema.ts";
import type { FormatModule, Issue, RecallFeedback, SelfGrade } from "./types.ts";

export const RECALL_ANGLES = ["explain", "why", "connect", "example", "compare", "applied"] as const;
export const SELF_GRADES: SelfGrade[] = ["missed", "partial", "got_it"];

export const RecallSchema = QuestionBase.extend({
  format: z.literal("recall"),
  prompt: z.string().min(1),
  modelAnswer: z.string().min(1),
  keyPoints: z.array(z.string().min(1)).min(2).max(6),
  connects: z.array(Id).optional(), // "connect" prompts: the other concept(s) it links to
}).strict();

export type Recall = z.infer<typeof RecallSchema>;

const SOURCE_REF = /\b(?:lectures?|slides?|professor|prof\.|in class|the course|the reading)\b/i;

export interface RecallResponse {
  text: string;
  selfGrade: SelfGrade;
  keyPointsHit?: number[];
}

export function parseRecallResponse(raw: unknown): RecallResponse {
  const r = (raw ?? {}) as Partial<RecallResponse>;
  if (typeof r.text !== "string") throw new Error("Typed answer missing.");
  if (!SELF_GRADES.includes(r.selfGrade as SelfGrade)) throw new Error("Grade yourself first: missed, partial or got it.");
  return {
    text: r.text.slice(0, 5000),
    selfGrade: r.selfGrade as SelfGrade,
    keyPointsHit: Array.isArray(r.keyPointsHit) ? r.keyPointsHit.filter((n) => Number.isInteger(n)) : [],
  };
}

export const recall: FormatModule<Recall> = {
  id: "recall",
  label: "Typed recall",
  autoGraded: false,
  schema: RecallSchema,

  check(q, where) {
    const issues: Issue[] = [];
    const warn = (message: string) => issues.push({ level: "warning", where, message });
    if (q.angle && !(RECALL_ANGLES as readonly string[]).includes(q.angle))
      warn(`recall angle "${q.angle}" is unusual (use ${RECALL_ANGLES.join(", ")})`);
    if (q.angle === "connect" && !q.connects?.length) warn('a "connect" prompt should list the concept(s) it connects to in "connects"');
    const m = q.prompt.match(SOURCE_REF);
    if (m) warn(`prompt mentions "${m[0]}"; ask about the content directly`);
    if (q.modelAnswer.length > 900) warn(`model answer is long (${q.modelAnswer.length} characters); aim for a short paragraph`);
    q.keyPoints.forEach((k, i) => k.length > 140 && warn(`key point ${i + 1} is long; key points are a checklist, keep each short`));
    return issues;
  },

  present(q) {
    return { format: "recall", stem: q.prompt, angle: q.angle, options: [] };
  },

  feedback(q, _presented, response): RecallFeedback {
    const r = parseRecallResponse(response);
    return {
      format: "recall",
      correct: r.selfGrade === "got_it",
      selfGrade: r.selfGrade,
      response: r.text,
      keyPointsHit: r.keyPointsHit ?? [],
      modelAnswer: q.modelAnswer,
      keyPoints: q.keyPoints,
    };
  },
};
