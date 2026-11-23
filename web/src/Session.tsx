import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AnswerResult, type Review } from "./api.ts";
import type { Item } from "./api.ts";
import { go } from "./App.tsx";
import { md } from "./md.ts";

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII"];
const FLAG_REASONS: [string, string][] = [
  ["wrong_key", "The marked answer is wrong"],
  ["ambiguous", "More than one answer is defensible"],
  ["length_tell", "The answer is guessable from the wording"],
  ["typo", "Typo or unclear wording"],
  ["other", "Something else"],
];
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const UNDO = isMac ? "⌘Z" : "Ctrl+Z";
const REDO = isMac ? "⌘⇧Z" : "Ctrl+Shift+Z";

type Presented = Item["presented"];

/**
 * A practice session. Two views:
 *  - live: the current question (answer → feedback → next)
 *  - review: an earlier answered question, shown exactly as answered (Cmd-Z / Cmd-Shift-Z).
 *    Looking back never changes an answer; returning brings back the live view as you left it.
 */
export function Session({ sessionId, startInReview = false }: { sessionId: number; startInReview?: boolean }) {
  const [item, setItem] = useState<Item | null>(null);
  const [done, setDone] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const [confidence, setConfidence] = useState<"sure" | "unsure" | null>(null);
  const [result, setResult] = useState<AnswerResult | null>(null);
  const [review, setReview] = useState<Extract<Review, { found: true }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(() => sessionStorage.getItem(`note-${sessionId}`));
  const shownAt = useRef(performance.now());

  const loadNext = useCallback(
    async (redirectIfDone = true) => {
      setError(null);
      try {
        const cur = await api.current(sessionId);
        if (cur.done) {
          setItem(null);
          setDone(true);
          if (redirectIfDone) go(`/summary/${sessionId}`);
          return;
        }
        setItem(cur);
        setChoice(null);
        setConfidence(null);
        setResult(null);
        shownAt.current = performance.now();
        window.scrollTo({ top: 0 });
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    loadNext(!startInReview);
    if (startInReview)
      api.review(sessionId, {}).then((r) => (r.found ? setReview(r) : go(`/summary/${sessionId}`))).catch((e) => setError(e.message));
  }, [loadNext, startInReview, sessionId]);

  const submit = useCallback(async () => {
    if (!item || !choice || !confidence || busy || result) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.answer(sessionId, {
        questionId: item.questionId,
        response: choice,
        confidence,
        responseMs: performance.now() - shownAt.current,
      });
      setResult(r);
      setNote(null);
      sessionStorage.removeItem(`note-${sessionId}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [item, choice, confidence, busy, result, sessionId]);

  const flash = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 1800);
  };

  const exitReview = useCallback(() => {
    setReview(null);
    if (done) go(`/summary/${sessionId}`);
    else if (startInReview) go(`/session/${sessionId}`); // drop "/review" from the URL
    else window.scrollTo({ top: 0 });
  }, [done, startInReview, sessionId]);

  /** Cmd-Z: step back to the answered question before the one on screen. */
  const back = useCallback(async () => {
    const before = review?.attemptId ?? result?.attemptId;
    try {
      const r = await api.review(sessionId, before != null ? { before } : {});
      if (!r.found) return flash(review || result ? "That's the first question of this session." : "Nothing answered yet in this session.");
      setReview(r);
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError((e as Error).message);
    }
  }, [review, result, sessionId]);

  /** Cmd-Shift-Z: step forward again, ending back at the live question. */
  const forward = useCallback(async () => {
    if (!review) return;
    try {
      const r = await api.review(sessionId, { after: review.attemptId });
      if (!r.found || (result && r.attemptId === result.attemptId)) exitReview();
      else {
        setReview(r);
        window.scrollTo({ top: 0 });
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [review, result, sessionId, exitReview]);

  const endEarly = async () => {
    if (!confirm("End this session now? Your answers so far are saved.")) return;
    await api.end(sessionId).catch(() => {});
    go(`/summary/${sessionId}`);
  };

  // Keyboard: 1–6 or A–F choose · Q sure · W unsure · Enter check/next · Cmd-Z back · Cmd-Shift-Z forward.
  // The handler reads the latest state through a ref so fast typing never sees stale values.
  const latest = useRef({ item, result, review, submit, loadNext, back, forward, exitReview });
  latest.current = { item, result, review, submit, loadNext, back, forward, exitReview };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = latest.current;
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, select")) return; // keep native undo/typing in fields
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.shiftKey ? s.forward() : s.back();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const enter = e.key === "Enter" && !t.closest(".linkish, .flag-form");
      if (s.review) {
        if (enter) {
          e.preventDefault();
          s.exitReview();
        }
        return;
      }
      if (!s.item) return;
      if (enter) {
        e.preventDefault();
        s.result ? s.loadNext() : s.submit();
        return;
      }
      if (s.result) return;
      const k = e.key.toLowerCase();
      const opts = s.item.presented.options;
      if (k === "q") setConfidence("sure");
      else if (k === "w") setConfidence("unsure");
      else {
        const o = /^[1-6]$/.test(k) ? opts[Number(k) - 1] : opts.find((x) => x.letter.toLowerCase() === k);
        if (o) setChoice(o.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (done && !review && !startInReview) go(`/summary/${sessionId}`);
  }, [done, review, startInReview, sessionId]);

  // ---------- review view ----------
  if (review) {
    const returnLabel = done ? "Back to results" : `Back to question ${item?.position ?? ""}`;
    return (
      <div className="page session">
        <div className="review-bar">
          <div>
            <strong>Looking back at question {review.position}</strong>
            <span className="muted small"> · your answer stays as it was</span>
          </div>
          <div className="review-actions">
            <button className="chip small" disabled={!review.hasEarlier} onClick={back} title={UNDO}>
              ← Earlier
            </button>
            <button className="chip small" onClick={forward} title={REDO}>
              Later →
            </button>
          </div>
        </div>
        <QuestionCard presented={review.presented} retest={review.retest} choice={review.choice} result={review.result} />
        <FeedbackPanel
          key={review.attemptId}
          result={review.result}
          courseId={review.courseId}
          questionId={review.questionId}
          nextLabel={returnLabel}
          onNext={exitReview}
        />
        {toast && <div className="toast">{toast}</div>}
        <p className="muted small hint">
          {UNDO} further back · {REDO} or Enter to return
        </p>
      </div>
    );
  }

  // ---------- live view ----------
  if (!item) return <div className="page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;
  const p = item.presented;

  return (
    <div className="page session">
      <div className="progress-row">
        <span className="muted small">
          Question {item.position} of {item.total}
        </span>
        <button className="linkish small" onClick={endEarly}>
          End session
        </button>
      </div>
      <div className="progress">
        <div style={{ width: `${((item.position - (result ? 0 : 1)) / item.total) * 100}%` }} />
      </div>
      {note && <div className="banner">{note}</div>}

      <QuestionCard presented={p} retest={item.retest} choice={choice} result={result} onChoose={result ? undefined : setChoice}>
        {!result && (
          <div className="answer-bar">
            <div className="confidence" role="radiogroup" aria-label="How sure are you?">
              <span className="muted small">How sure are you?</span>
              <button className={`chip ${confidence === "sure" ? "on" : ""}`} role="radio" aria-checked={confidence === "sure"} onClick={() => setConfidence("sure")}>
                Sure <kbd>Q</kbd>
              </button>
              <button className={`chip ${confidence === "unsure" ? "on" : ""}`} role="radio" aria-checked={confidence === "unsure"} onClick={() => setConfidence("unsure")}>
                Unsure <kbd>W</kbd>
              </button>
            </div>
            <button className="primary" disabled={!choice || !confidence || busy} onClick={submit}>
              Check <kbd>↵</kbd>
            </button>
          </div>
        )}
      </QuestionCard>

      {result && (
        <FeedbackPanel
          key={result.attemptId}
          result={result}
          courseId={item.courseId}
          questionId={item.questionId}
          nextLabel="Next"
          onNext={() => loadNext()}
        />
      )}
      {error && <p className="error">{error}</p>}
      {toast && <div className="toast">{toast}</div>}
      <p className="muted small hint">
        {result
          ? `Enter for next · ${UNDO} to look back at the previous question`
          : `1–${p.options.length} or A–${p.options.at(-1)!.letter} to choose · Q sure · W unsure · Enter to check · ${UNDO} previous question`}
      </p>
    </div>
  );
}

function QuestionCard({
  presented: p,
  retest,
  choice,
  result,
  onChoose,
  children,
}: {
  presented: Presented;
  retest: boolean;
  choice: string | null;
  result: AnswerResult | Extract<Review, { found: true }>["result"] | null;
  onChoose?: (id: string) => void;
  children?: React.ReactNode;
}) {
  const optionState = (id: string) => {
    if (!result) return choice === id ? "selected" : "";
    if (id === result.correctOptionId) return "correct";
    if (id === result.chosenOptionId) return "wrong";
    return "dim";
  };
  return (
    <article className="card question">
      <div className="badges">
        {retest && <span className="tag tag-retest">Second look</span>}
        {p.polarity === "not" && <span className="tag tag-neutral">NOT question</span>}
      </div>
      <p className="stem" dangerouslySetInnerHTML={md(p.stem)} />
      {p.statements && (
        <ol className="statements">
          {p.statements.map((s, i) => (
            <li key={i}>
              <span className="roman">{ROMAN[i]}.</span> <span dangerouslySetInnerHTML={md(s)} />
            </li>
          ))}
        </ol>
      )}
      <div className="options" role="radiogroup">
        {p.options.map((o) => (
          <button
            key={o.id}
            role="radio"
            aria-checked={choice === o.id}
            className={`option ${optionState(o.id)}`}
            disabled={!onChoose}
            onClick={() => onChoose?.(o.id)}
          >
            <span className="letter">{o.letter}</span>
            <span className="option-text" dangerouslySetInnerHTML={md(o.text)} />
            {result && o.id === result.correctOptionId && <span className="mark">✓</span>}
            {result && !result.correct && o.id === result.chosenOptionId && <span className="mark">✗</span>}
          </button>
        ))}
      </div>
      {children}
    </article>
  );
}

function FeedbackPanel({
  result,
  courseId,
  questionId,
  nextLabel,
  onNext,
}: {
  result: AnswerResult | Extract<Review, { found: true }>["result"];
  courseId: string;
  questionId: string;
  nextLabel: string;
  onNext: () => void;
}) {
  const nextRef = useRef<HTMLButtonElement>(null);
  useEffect(() => nextRef.current?.focus({ preventScroll: true }), []);
  const verdictNote = result.correct
    ? result.confidence === "unsure"
      ? "Right, but you weren't sure. Read why so it sticks."
      : null
    : result.confidence === "sure"
      ? "You were sure about this one. Errors you were confident about are the easiest to fix once you see why."
      : null;

  return (
    <section className={`card feedback ${result.correct ? "is-correct" : "is-wrong"}`} aria-live="polite">
      <div className="verdict">
        {result.correct ? <strong>✓ Correct</strong> : <strong>✗ Not quite. The answer is {result.correctLetter}.</strong>}
        {verdictNote && <p className="verdict-note">{verdictNote}</p>}
      </div>

      {!result.correct && result.chosenWhy && (
        <div className="fb-block">
          <h3>Why {result.chosenLetter} is wrong</h3>
          <p dangerouslySetInnerHTML={md(result.chosenWhy)} />
        </div>
      )}
      <div className="fb-block">
        <h3>Why {result.correctLetter} is right</h3>
        <p dangerouslySetInnerHTML={md(result.why)} />
      </div>
      {result.hook && (
        <div className="fb-block hook">
          <h3>Memory hook</h3>
          <p dangerouslySetInnerHTML={md(result.hook)} />
        </div>
      )}
      {result.retestQueued && <p className="muted small">This concept will come back in a few questions, worded differently.</p>}

      <details className="more">
        <summary>More detail</summary>
        <div className="fb-block">
          <h3>Concept</h3>
          <p>
            <strong>{result.concept.name}</strong> · {result.concept.unit}
            {result.concept.summary && (
              <>
                <br />
                <span dangerouslySetInnerHTML={md(result.concept.summary)} />
              </>
            )}
          </p>
        </div>
        <div className="fb-block">
          <h3>Source</h3>
          <ul className="sources">
            {result.sources.map((s, i) => (
              <li key={i}>
                {s.role === "supporting" && <span className="tag tag-supporting">supporting</span>} {s.text}
              </li>
            ))}
          </ul>
        </div>
        {result.others.length > 0 && (
          <div className="fb-block">
            <h3>The other options</h3>
            <ul className="others">
              {result.others.map((o) => (
                <li key={o.letter}>
                  <strong>{o.letter}.</strong> <span dangerouslySetInnerHTML={md(o.text)} />
                  {o.why && (
                    <>
                      {" "}
                      <span className="muted">— </span>
                      <span className="muted" dangerouslySetInnerHTML={md(o.why)} />
                    </>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </details>

      <div className="fb-actions">
        <FlagButton courseId={courseId} questionId={questionId} attemptId={result.attemptId} />
        <button ref={nextRef} className="primary" onClick={onNext}>
          {nextLabel} <kbd>↵</kbd>
        </button>
      </div>
    </section>
  );
}

function FlagButton({ courseId, questionId, attemptId }: { courseId: string; questionId: string; attemptId: number }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(FLAG_REASONS[0][0]);
  const [note, setNote] = useState("");
  const [state, setState] = useState<"idle" | "sent" | "error">("idle");

  if (state === "sent") return <span className="muted small">Flagged. Claude will see it in the next top-up.</span>;
  if (!open)
    return (
      <button className="linkish small" onClick={() => setOpen(true)}>
        ⚑ Flag this question
      </button>
    );
  return (
    <div className="flag-form">
      <select value={reason} onChange={(e) => setReason(e.target.value)} aria-label="What's wrong?">
        {FLAG_REASONS.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      <input placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
      <button
        className="chip"
        onClick={() =>
          api
            .flag({ courseId, questionId, attemptId, reason, note })
            .then(() => setState("sent"))
            .catch(() => setState("error"))
        }
      >
        Send
      </button>
      <button className="linkish small" onClick={() => setOpen(false)}>
        Cancel
      </button>
      {state === "error" && <span className="error small">Couldn't save the flag.</span>}
    </div>
  );
}
