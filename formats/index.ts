import { mcq } from "./mcq.ts";
import type { FormatModule } from "./types.ts";

// Register new formats here (Phase 3 adds "recall").
export const FORMATS: Record<string, FormatModule> = {
  [mcq.id]: mcq,
};

export function getFormat(id: string): FormatModule {
  const f = FORMATS[id];
  if (!f) throw new Error(`Unknown question format "${id}"`);
  return f;
}

export type { FormatModule, Presented, Feedback, Issue } from "./types.ts";
