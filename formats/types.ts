import type { z } from "zod";

export interface Issue {
  level: "error" | "warning";
  where: string;
  message: string;
}

export interface PresentedOption {
  id: string;
  letter: string;
  text: string; // final wording, with letters/numerals resolved for combination options
}

/** What the student sees. Stored with each attempt so a review shows exactly what was on screen. */
export interface Presented {
  format: string;
  stem: string;
  statements?: string[];
  polarity?: "normal" | "not";
  angle?: string; // typed recall: explain / why / connect / example / compare
  options: PresentedOption[];
}

export interface OptionNote {
  letter: string;
  text: string;
  why: string | null;
}

export interface Feedback {
  format?: "mcq";
  correct: boolean;
  correctOptionId: string;
  correctLetter: string;
  chosenOptionId: string;
  chosenLetter: string;
  chosenWhy: string | null; // why the chosen (wrong) option is wrong
  why: string; // why the correct option is right
  hook: string | null;
  others: OptionNote[]; // explanations for the remaining options
}

export type SelfGrade = "missed" | "partial" | "got_it";

export interface RecallFeedback {
  format: "recall";
  correct: boolean; // self-graded "got it"
  selfGrade: SelfGrade;
  response: string; // what you typed
  keyPointsHit: number[]; // key points you ticked as covered
  modelAnswer: string;
  keyPoints: string[];
}

/**
 * One question format. Adding a format = adding a module that implements this
 * and registering it in formats/index.ts; the scheduler and database don't change.
 */
export interface FormatModule<Q = any> {
  id: string;
  label: string;
  autoGraded: boolean;
  schema: z.ZodType<Q>;
  /** Extra checks beyond the schema (references, quality tells). */
  check(q: Q, where: string): Issue[];
  present(q: Q, rand: () => number): Presented;
  feedback(q: Q, presented: Presented, response: unknown): Feedback | RecallFeedback;
}
