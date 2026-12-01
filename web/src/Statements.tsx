import { useState } from "react";
import { md } from "./md.ts";

export const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII"];

/**
 * The I, II, III… statements of a Roman-numeral question, each with a checkbox for marking the ones
 * you think apply while you work out the answer. Only a note to yourself: it isn't marked or saved
 * with your answer. Pass `ticked`/`onToggle` to keep the ticks elsewhere (a mock exam keeps them with
 * its answers); otherwise they live here until the question changes.
 */
export function StatementList({
  statements,
  className,
  ticked: controlled,
  onToggle,
  disabled,
}: {
  statements: string[];
  className: string;
  ticked?: number[];
  onToggle?: (i: number) => void;
  disabled?: boolean;
}) {
  const [own, setOwn] = useState<number[]>([]);
  const ticked = controlled ?? own;
  const toggle = onToggle ?? ((i: number) => setOwn((t) => (t.includes(i) ? t.filter((x) => x !== i) : [...t, i])));
  return (
    <ol className={`${className} with-ticks`}>
      {statements.map((s, i) => (
        <li key={i} className={ticked.includes(i) ? "ticked" : ""}>
          <label>
            <input type="checkbox" checked={ticked.includes(i)} disabled={disabled} onChange={() => toggle(i)} aria-label={`Statement ${ROMAN[i]} applies`} />
            <span className="roman">{ROMAN[i]}.</span> <span dangerouslySetInnerHTML={md(s)} />
          </label>
        </li>
      ))}
    </ol>
  );
}
