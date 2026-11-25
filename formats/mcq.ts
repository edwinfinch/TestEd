// Multiple choice: plain options, combination options ("A and C only", "All of the above"),
// and Roman-numeral statement options ("I and III only"). Plain and statement options are
// shuffled each time; combination options stay at the end and their letters are filled in
// after shuffling, so they always match what's on screen.
import { z } from "zod";
import { Id, QuestionBase } from "../shared/schema.ts";
import type { Feedback, FormatModule, Issue, Presented } from "./types.ts";

const PlainOption = z.object({ id: Id, text: z.string().min(1) }).strict();
const ComboOption = z
  .object({
    id: Id,
    combo: z.union([z.array(Id).min(1), z.enum(["all", "none"])]),
    // only: "A and C only" (default) · and: "A and C" · except: "All except B"
    mode: z.enum(["only", "and", "except"]).optional(),
  })
  .strict();
const StatementOption = z.object({ id: Id, statements: z.array(z.number().int().min(0)).min(1) }).strict();
const Option = z.union([PlainOption, ComboOption, StatementOption]);

export const McqSchema = QuestionBase.extend({
  format: z.literal("mcq"),
  stem: z.string().min(1),
  statements: z.array(z.string().min(1)).optional(),
  polarity: z.enum(["normal", "not"]).optional(),
  options: z.array(Option).min(2).max(6),
  answer: Id,
  why: z.string().min(1),
  optionWhy: z.record(z.string(), z.string().min(1)).optional(),
  hook: z.string().optional(),
}).strict();

export type Mcq = z.infer<typeof McqSchema>;
type Opt = Mcq["options"][number];

const isCombo = (o: Opt): o is Extract<Opt, { combo: unknown }> => "combo" in o;
const isStatement = (o: Opt): o is Extract<Opt, { statements: unknown }> => "statements" in o;
const isPlain = (o: Opt): o is Extract<Opt, { text: string }> => "text" in o;

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII"];
const LETTERS = "ABCDEF";

export function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

// "option b", "choice C", a lone capital B–F ("C reduces …", "B and D"), or "A and/or/only/,/)".
// It's a heuristic warning, so things like "Cluster B" may trip it and can be ignored.
const LETTER_REF = {
  exec(text: string) {
    return (
      text.match(/\b(?:options?|choices?|answers?)\s+[a-f]\b/i) ??
      text.match(/(?:^|[\s(“"])(?:[B-F]|A(?=\s+(?:and|or|only)\b|[,)]))(?=[\s.,;:)”"]|$)/)
    );
  },
};

const SOURCE_REF = /\b(?:lectures?|slides?|professor|prof\.|in class|the course|the reading)\b/i;

const plainLength = (s: string) => s.replace(/\*+/g, "").length;

function shuffle<T>(arr: T[], rand: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function statementLabel(indices: number[], total: number): string {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const names = sorted.map((i) => ROMAN[i]);
  return sorted.length === total ? joinList(names) : `${joinList(names)} only`;
}

function comboLabel(o: Extract<Opt, { combo: unknown }>, letterOf: Map<string, string>): string {
  if (o.combo === "all") return "All of the above";
  if (o.combo === "none") return "None of the above";
  const letters = o.combo.map((id) => letterOf.get(id) ?? "?").sort();
  const list = joinList(letters);
  switch (o.mode ?? "only") {
    case "and":
      return list;
    case "except":
      return `All except ${list}`;
    default:
      return `${list} only`;
  }
}

export const mcq: FormatModule<Mcq> = {
  id: "mcq",
  label: "Multiple choice",
  autoGraded: true,
  schema: McqSchema,

  check(q, where) {
    const issues: Issue[] = [];
    const err = (message: string) => issues.push({ level: "error", where, message });
    const warn = (message: string) => issues.push({ level: "warning", where, message });

    const ids = q.options.map((o) => o.id);
    const byId = new Map(q.options.map((o) => [o.id, o]));
    if (new Set(ids).size !== ids.length) err("option IDs must be unique");
    if (!byId.has(q.answer)) err(`answer "${q.answer}" is not one of the option IDs`);

    for (const o of q.options) {
      if (isCombo(o) && Array.isArray(o.combo)) {
        if (new Set(o.combo).size !== o.combo.length) err(`option "${o.id}" lists the same option twice`);
        for (const ref of o.combo) {
          const target = byId.get(ref);
          if (!target) err(`option "${o.id}" refers to missing option "${ref}"`);
          else if (isCombo(target)) err(`option "${o.id}" refers to another combination option "${ref}"`);
        }
      }
      if (isStatement(o)) {
        if (!q.statements?.length) err(`option "${o.id}" uses statements, but the question has no "statements"`);
        else
          for (const i of o.statements)
            if (i >= q.statements.length) err(`option "${o.id}" refers to statement ${i}, which doesn't exist`);
      }
    }
    if (q.statements?.length && !q.options.some(isStatement))
      warn('question has "statements" but no option refers to them');

    const why = q.optionWhy ?? {};
    for (const key of Object.keys(why)) {
      if (!byId.has(key)) err(`optionWhy has "${key}", which isn't an option ID`);
      if (key === q.answer) warn("optionWhy explains the correct option; put that in \"why\" instead");
    }
    for (const o of q.options)
      if (o.id !== q.answer && !isCombo(o) && !why[o.id])
        warn(`wrong option "${o.id}" has no optionWhy, so a student who picks it gets no specific feedback`);

    // Options are shuffled, so explanations must not point at options by letter or ID.
    const texts: [string, string][] = [["why", q.why], ["hook", q.hook ?? ""], ...Object.entries(why).map(([k, v]) => [`optionWhy.${k}`, v] as [string, string])];
    for (const [field, text] of texts) {
      const m = LETTER_REF.exec(text);
      if (m) warn(`${field} may refer to an option by letter ("${m[0].trim()}"); letters are shuffled, so describe the option's content instead`);
    }

    // Questions ask about the content directly; "according to the lecture" is noise.
    // (Explanations may still cite where something comes from.)
    const asked: [string, string][] = [
      ["stem", q.stem],
      ...(q.statements ?? []).map((s, i) => [`statement ${i + 1}`, s] as [string, string]),
      ...q.options.filter(isPlain).map((o) => [`option "${o.id}"`, o.text] as [string, string]),
    ];
    for (const [field, text] of asked) {
      const m = text.match(SOURCE_REF);
      if (m) warn(`${field} mentions "${m[0]}"; ask about the content directly instead of referring to the lecture or slides`);
    }

    // Length tell: the correct option shouldn't stand out as the longest.
    const ans = byId.get(q.answer);
    if (ans && isPlain(ans)) {
      const others = q.options.filter((o) => o.id !== q.answer && isPlain(o)).map((o) => plainLength((o as { text: string }).text));
      const longestOther = Math.max(0, ...others);
      const len = plainLength(ans.text);
      if (others.length && len > longestOther * 1.15 && len - longestOther > 5)
        warn(`correct option is clearly the longest (${len} vs ${longestOther} characters)`);
    }
    return issues;
  },

  present(q, rand) {
    const movable = shuffle(q.options.filter((o) => !isCombo(o)), rand);
    const pinned = q.options.filter(isCombo); // keep authored order, always last
    const order = [...movable, ...pinned];
    const letterOf = new Map(order.map((o, i) => [o.id, LETTERS[i]]));
    const total = q.statements?.length ?? 0;
    return {
      format: "mcq",
      stem: q.stem,
      statements: q.statements,
      polarity: q.polarity ?? "normal",
      options: order.map((o) => ({
        id: o.id,
        letter: letterOf.get(o.id)!,
        text: isCombo(o) ? comboLabel(o, letterOf) : isStatement(o) ? statementLabel(o.statements, total) : o.text,
      })),
    } satisfies Presented;
  },

  feedback(q, presented, response): Feedback {
    const chosen = String(response);
    const letter = (id: string) => presented.options.find((o) => o.id === id)?.letter ?? "?";
    const why = q.optionWhy ?? {};
    return {
      format: "mcq",
      correct: chosen === q.answer,
      correctOptionId: q.answer,
      correctLetter: letter(q.answer),
      chosenOptionId: chosen,
      chosenLetter: letter(chosen),
      chosenWhy: chosen === q.answer ? null : (why[chosen] ?? null),
      why: q.why,
      hook: q.hook ?? null,
      others: presented.options
        .filter((o) => o.id !== q.answer && o.id !== chosen)
        .map((o) => ({ letter: o.letter, text: o.text, why: why[o.id] ?? null })),
    };
  },
};
