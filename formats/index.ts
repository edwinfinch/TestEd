import { mcq } from "./mcq.ts";
import { recall } from "./recall.ts";
import type { FormatModule } from "./types.ts";

// Register new formats here.
export const FORMATS: Record<string, FormatModule> = {
  [mcq.id]: mcq,
  [recall.id]: recall,
};

export function getFormat(id: string): FormatModule {
  const f = FORMATS[id];
  if (!f) throw new Error(`Unknown question format "${id}"`);
  return f;
}

export type { FormatModule, Presented, Feedback, Issue, RecallFeedback, SelfGrade } from "./types.ts";
