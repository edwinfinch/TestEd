import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AnswerResult, type McqResult, type RecallResult, type Reveal, type Review, type SelfGrade } from "./api.ts";
import type { Item } from "./api.ts";
import { go } from "./App.tsx";
import { offerBreak } from "./Break.tsx";
import { md } from "./md.ts";
import { MyHooks } from "./MyHooks.tsx";

import { StatementList } from "./Statements.tsx";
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
type AnyResult = AnswerResult | Extract<Review, { found: true }>["result"];
const isRecall = (r: AnyResult | null): r is RecallResult => !!r && r.format === "recall";
const GRADES: { id: SelfGrade; label: string; key: string }[] = [
  { id: "missed", label: "Missed it", key: "1" },
  { id: "partial", label: "Partly", key: "2" },
  { id: "got_it", label: "Got it", key: "3" },
];
const ANGLE_LABEL: Record<string, string> = {
  explain: "Explain it",
  why: "Why?",
  connect: "Connect it",
  example: "Your own example",
  compare: "Compare",
  applied: "Apply it",
};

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
  const [recallText, setRecallText] = useState("");
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [hits, setHits] = useState<number[]>([]);
  const [crossed, setCrossed] = useState<string[]>([]);
  // After a typed answer graded "missed" or "partly": a page to write what you missed from memory.
  // Kept only in this component: never sent to the server, never scored.
  const [rewrite, setRewrite] = useState<{ prompt: string; missed: string[]; checked: boolean } | null>(null);
  const [rewriteText, setRewriteText] = useState("");
  const shownAt = useRef(performance.now());

  const loadNext = useCallback(
    async (redirectIfDone = true) => {
      setError(null);
      try {
        const cur = await api.current(sessionId);
        if (cur.done) {
          setItem(null);
          setDone(true);
          if (redirectIfDone) {
            offerBreak(sessionId);
            go(`/summary/${sessionId}`);
          }
          return;
        }
        setItem(cur);
        setChoice(null);
        setConfidence(null);
        setResult(null);
        setRecallText("");
        setReveal(null);
        setHits([]);
        setCrossed([]);
        setRewrite(null);
        setRewriteText("");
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

  /** Typed recall: show the model answer once you've written yours (your text is locked from here on). */
  const doReveal = useCallback(async () => {
    if (!item || reveal || item.presented.format !== "recall") return;
    try {
      const r = await api.reveal(sessionId, item.questionId);
      setReveal(r);
      (document.activeElement as HTMLElement | null)?.blur();
    } catch (e) {
      setError((e as Error).message);
    }
  }, [item, reveal, sessionId]);

  const gradeRecall = useCallback(
    async (selfGrade: SelfGrade) => {
      if (!item || !reveal || result || busy) return;
      setBusy(true);
      setError(null);
      try {
        const r = await api.answer(sessionId, {
          questionId: item.questionId,
          response: { text: recallText, selfGrade, keyPointsHit: hits },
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
    },
    [item, reveal, result, busy, sessionId, recallText, hits],
  );

  // Choosing a crossed-out option brings it back; crossing out the chosen one clears the choice.
  const choose = (id: string) => {
    setChoice(id);
    setCrossed((c) => c.filter((x) => x !== id));
  };
  const toggleCross = (id: string) => {
    setCrossed((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
    setChoice((ch) => (ch === id ? null : ch));
  };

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

  /** Pause or resume a timed session: the clock stops, the question is hidden, and paused time isn't study time. */
  const togglePause = useCallback(async () => {
    if (!item?.timer) return;
    const pausing = !item.timer.pausedAt;
    try {
      const r = await api.pause(sessionId, pausing);
      // Don't count the pause in how long you took to answer.
      if (!pausing && item.timer.pausedAt) shownAt.current += Math.max(0, Date.now() - Date.parse(item.timer.pausedAt));
      setItem((it) => it && it.timer && { ...it, timer: { ...it.timer, pausedAt: r.pausedAt, endsAt: r.endsAt } });
    } catch (e) {
      setError((e as Error).message);
    }
  }, [item, sessionId]);

  const endEarly = async () => {
    if (!confirm("End this session now? Your answers so far are saved.")) return;
    await api.end(sessionId).catch(() => {});
    offerBreak(sessionId);
    go(`/summary/${sessionId}`);
  };

  /** Move on from the current question, stopping at the write-what-you-missed page after a missed or partial typed answer. */
  const next = useCallback(() => {
    if (item?.presented.format === "recall" && isRecall(result) && result.selfGrade !== "got_it" && !rewrite) {
      const missed = result.keyPoints.filter((_, i) => !result.keyPointsHit.includes(i));
      setRewrite({ prompt: item.presented.stem, missed: missed.length ? missed : result.keyPoints, checked: false });
      setRewriteText("");
      window.scrollTo({ top: 0 });
      return;
    }
    loadNext();
  }, [item, result, rewrite, loadNext]);

  // Keyboard: 1–6 or A–F choose · Q sure · W unsure · Enter check/next · Cmd-Z back · Cmd-Shift-Z forward.
  // The handler reads the latest state through a ref so fast typing never sees stale values.
  const latest = useRef({ item, result, review, submit, loadNext, next, back, forward, exitReview, reveal, doReveal, gradeRecall, rewrite, togglePause });
  latest.current = { item, result, review, submit, loadNext, next, back, forward, exitReview, reveal, doReveal, gradeRecall, rewrite, togglePause };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = latest.current;
      const t = e.target as HTMLElement;
      // Keep native typing and undo in text fields (checkboxes and buttons don't count).
      if (t.closest('textarea, select, input:not([type="checkbox"]):not([type="radio"])')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.shiftKey ? s.forward() : s.back();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const enter = e.key === "Enter" && !t.closest(".linkish, .flag-form, .my-hooks");
      if (s.review) {
        if (enter) {
          e.preventDefault();
          s.exitReview();
        }
        return;
      }
      if (!s.item) return;
      if (s.item.timer?.pausedAt) {
        // Paused: Enter resumes; every other key waits.
        if (enter) {
          e.preventDefault();
          s.togglePause();
        }
        return;
      }
      if (s.item.presented.format === "recall") {
        // Typed recall: Enter shows the model answer (or moves on once graded); 1–3 grade yourself.
        if (enter) {
          e.preventDefault();
          if (s.rewrite && !s.rewrite.checked) setRewrite((r) => r && { ...r, checked: true });
          else if (s.result) s.next();
          else if (!s.reveal) s.doReveal();
          return;
        }
        if (s.reveal && !s.result && /^[1-3]$/.test(e.key)) s.gradeRecall(GRADES[Number(e.key) - 1].id);
        return;
      }
      if (enter) {
        e.preventDefault();
        s.result ? s.loadNext() : s.submit();
        return;
      }
      if (s.result) return;
      const k = e.key.toLowerCase();
      const opts = s.item.presented.options;
      if (e.shiftKey) {
        // Shift + number or letter crosses an option out (or back in). e.code, since Shift+1 types "!".
        const m = e.code.match(/^(?:Digit([1-6])|Key([A-F]))$/);
        const o = m && (m[1] ? opts[Number(m[1]) - 1] : opts.find((x) => x.letter === m[2]));
        if (o) {
          e.preventDefault();
          toggleCross(o.id);
        }
        return;
      }
      if (k === "q") setConfidence("sure");
      else if (k === "w") setConfidence("unsure");
      else {
        const o = /^[1-6]$/.test(k) ? opts[Number(k) - 1] : opts.find((x) => x.letter.toLowerCase() === k);
        if (o) choose(o.id);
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
        {isRecall(review.result) ? (
          <>
            <RecallCard presented={review.presented} elaboration={review.elaboration} text={review.result.response} locked />
            <RecallPanel
              key={review.attemptId}
              modelAnswer={review.result.modelAnswer}
              keyPoints={review.result.keyPoints}
              hits={review.result.keyPointsHit}
              graded={review.result}
              concept={review.result.concept}
              sources={review.result.sources}
              courseId={review.courseId}
              questionId={review.questionId}
              nextLabel={returnLabel}
              onNext={exitReview}
            />
          </>
        ) : (
          <>
            <QuestionCard presented={review.presented} retest={review.retest} choice={review.choice} result={review.result} />
            <FeedbackPanel
              key={review.attemptId}
              result={review.result}
              courseId={review.courseId}
              questionId={review.questionId}
              nextLabel={returnLabel}
              onNext={exitReview}
            />
          </>
        )}
        {toast && <div className="toast">{toast}</div>}
        <ShortcutHint>
          {UNDO} further back · {REDO} or Enter to return
        </ShortcutHint>
      </div>
    );
  }

  // ---------- live view ----------
  if (!item) return <div className="page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;
  const p = item.presented;

  return (
    <div className="page session">
      {item.timer ? (
        <TimedProgress position={item.position} timer={item.timer} onEnd={endEarly} onPause={togglePause} />
      ) : (
        <>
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
        </>
      )}
      {note && <div className="banner">{note}</div>}
      {item.timer?.pausedAt ? (
        <PausedCard onResume={togglePause} />
      ) : (
      <>

      {rewrite ? (
        <RewriteCard
          prompt={rewrite.prompt}
          missed={rewrite.missed}
          checked={rewrite.checked}
          text={rewriteText}
          onText={setRewriteText}
          onCheck={() => setRewrite((r) => r && { ...r, checked: true })}
          onNext={() => loadNext()}
        />
      ) : p.format === "recall" ? (
        <>
          <RecallCard presented={p} elaboration={item.elaboration} keyPointCount={item.keyPointCount} text={recallText} onText={setRecallText} locked={!!reveal} onReveal={doReveal} />
          {reveal && (
            <RecallPanel
              modelAnswer={reveal.modelAnswer}
              keyPoints={reveal.keyPoints}
              hits={isRecall(result) ? result.keyPointsHit : hits}
              onToggle={result ? undefined : (i) => setHits((h) => (h.includes(i) ? h.filter((x) => x !== i) : [...h, i]))}
              graded={isRecall(result) ? result : null}
              onGrade={gradeRecall}
              busy={busy}
              concept={reveal.concept}
              sources={reveal.sources}
              courseId={item.courseId}
              questionId={item.questionId}
              nextLabel="Next"
              onNext={result ? next : undefined}
            />
          )}
        </>
      ) : (
      <QuestionCard
        presented={p}
        retest={item.retest}
        choice={choice}
        result={result as McqResult | null}
        onChoose={result ? undefined : choose}
        crossed={crossed}
        onCross={result ? undefined : toggleCross}
      >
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
      )}

      {result && !isRecall(result) && (
        <FeedbackPanel
          key={result.attemptId}
          result={result}
          courseId={item.courseId}
          questionId={item.questionId}
          nextLabel="Next"
          onNext={() => loadNext()}
        />
      )}
      </>
      )}
      {error && <p className="error">{error}</p>}
      {toast && <div className="toast">{toast}</div>}
      <ShortcutHint>
        {p.format === "recall"
          ? result
            ? `Enter for next · ${UNDO} to look back`
            : reveal
              ? "Tick the key points you covered · 1 missed it · 2 partly · 3 got it"
              : `Write your answer, then ${isMac ? "⌘" : "Ctrl+"}Enter to compare it with the model answer`
          : result
            ? `Enter for next · ${UNDO} to look back at the previous question`
            : `1–${p.options.length} or A–${p.options.at(-1)!.letter} to choose · Shift+key or right-click to cross out · Q sure · W unsure · Enter to check · ${UNDO} previous question`}
      </ShortcutHint>
    </div>
  );
}

/** The keyboard shortcuts line, folded away behind a text button (your choice is remembered). */
function ShortcutHint({ children }: { children: React.ReactNode }) {
  const [shown, setShown] = useState(() => {
    try {
      return localStorage.getItem("tested.shortcuts") === "shown";
    } catch {
      return false;
    }
  });
  const toggle = () =>
    setShown((v) => {
      try {
        localStorage.setItem("tested.shortcuts", v ? "hidden" : "shown");
      } catch {
        /* ignore */
      }
      return !v;
    });
  return (
    <div className="hint">
      <button className="linkish small" onClick={toggle} tabIndex={-1}>
        {shown ? "Hide keyboard shortcuts" : "Show keyboard shortcuts"}
      </button>
      {shown && <p className="muted small hint-text">{children}</p>}
    </div>
  );
}

export function QuestionCard({
  presented: p,
  retest,
  choice,
  result,
  onChoose,
  crossed = [],
  onCross,
  children,
}: {
  presented: Presented;
  retest: boolean;
  choice: string | null;
  result: AnyResult | null;
  onChoose?: (id: string) => void;
  crossed?: string[];
  onCross?: (id: string) => void;
  children?: React.ReactNode;
}) {
  const optionState = (id: string) => {
    if (!result || isRecall(result)) return choice === id ? "selected" : "";
    if (id === result.correctOptionId) return "correct";
    if (id === result.chosenOptionId) return "wrong";
    return "dim";
  };
  return (
    <article className="card question">
      <div className="badges">
        {retest && <span className="tag tag-retest">Second look</span>}
      </div>
      <p className="stem" dangerouslySetInnerHTML={md(p.stem)} />
      {p.statements && <StatementList key={p.stem} statements={p.statements} className="statements" />}
      <OptionList options={p.options} choice={choice} stateOf={optionState} onChoose={onChoose} crossed={crossed} onCross={onCross} result={result} />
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
  result: AnyResult;
  courseId: string;
  questionId: string;
  nextLabel: string;
  onNext: () => void;
}) {
  const nextRef = useRef<HTMLButtonElement>(null);
  useEffect(() => nextRef.current?.focus({ preventScroll: true }), []);
  if (isRecall(result)) return null;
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
      <MyHooks courseId={courseId} questionId={questionId} />
      {result.retestQueued && <p className="muted small">This concept will come back in a few questions, worded differently.</p>}
      {result.elaborationQueued && <p className="muted small">In a couple of questions you'll explain this in your own words.</p>}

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

function RecallCard({
  presented: p,
  elaboration,
  keyPointCount = 0,
  text,
  onText,
  locked,
  onReveal,
}: {
  presented: Presented;
  elaboration?: boolean;
  keyPointCount?: number;
  text: string;
  onText?: (t: string) => void;
  locked: boolean;
  onReveal?: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!locked) ref.current?.focus({ preventScroll: true });
  }, [locked]);
  const angle = p.angle;
  return (
    <article className="card question recall">
      <div className="badges">
        <span className="tag tag-neutral">Typed answer</span>
        {elaboration && <span className="tag tag-retest">Explain it: you just missed or weren't sure</span>}
        {angle && ANGLE_LABEL[angle] && <span className="tag tag-neutral">{ANGLE_LABEL[angle]}</span>}
      </div>
      <p className="stem" dangerouslySetInnerHTML={md(p.stem)} />
      {!locked && keyPointCount > 0 && (
        <p className="keypoint-count muted small" aria-label={`The model answer has ${keyPointCount} key points`}>
          <span className="boxes" aria-hidden>
            {Array.from({ length: keyPointCount }, (_, i) => (
              <span key={i} className="box" />
            ))}
          </span>
          {keyPointCount} key points to hit
        </p>
      )}
      {locked ? (
        <div className="your-answer">
          <h3>Your answer</h3>
          {text.trim() ? <p className="typed">{text}</p> : <p className="muted">(left blank)</p>}
        </div>
      ) : (
        <>
          <textarea
            ref={ref}
            className="recall-input"
            rows={9}
            placeholder="Write it in your own words, as if explaining to a classmate…"
            value={text}
            onChange={(e) => onText?.(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                onReveal?.();
              }
            }}
          />
          <div className="answer-bar">
            {/* Hidden rather than removed once you type, so the button never moves. */}
            <span className="muted small" style={{ visibility: text.trim() ? "hidden" : "visible" }}>
              Even a rough attempt helps: retrieving is what builds memory.
            </span>
            <button className="primary push-right" onClick={onReveal}>
              Compare with model answer <kbd>{isMac ? "⌘↵" : "Ctrl↵"}</kbd>
            </button>
          </div>
        </>
      )}
    </article>
  );
}

function RecallPanel({
  modelAnswer,
  keyPoints,
  hits,
  onToggle,
  graded,
  onGrade,
  busy,
  concept,
  sources,
  courseId,
  questionId,
  nextLabel,
  onNext,
}: {
  modelAnswer: string;
  keyPoints: string[];
  hits: number[];
  onToggle?: (i: number) => void;
  graded: RecallResult | null;
  onGrade?: (g: SelfGrade) => void;
  busy?: boolean;
  concept: { name: string; unit: string; summary: string | null };
  sources: { role: string; text: string }[];
  courseId: string;
  questionId: string;
  nextLabel: string;
  onNext?: () => void;
}) {
  const nextRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (graded) nextRef.current?.focus({ preventScroll: true });
  }, [graded]);
  const tone = graded ? (graded.selfGrade === "got_it" ? "is-correct" : graded.selfGrade === "missed" ? "is-wrong" : "is-partial") : "is-pending";
  return (
    <section className={`card feedback recall-panel ${tone}`} aria-live="polite">
      <div className="fb-block">
        <h3>Model answer</h3>
        <p dangerouslySetInnerHTML={md(modelAnswer)} />
      </div>
      <div className="fb-block">
        <h3>Key points {onToggle ? "· tick the ones your answer covered" : ""}</h3>
        <ul className="keypoints">
          {keyPoints.map((k, i) => (
            <li key={i}>
              <label className={onToggle ? "" : "readonly"}>
                <input type="checkbox" checked={hits.includes(i)} disabled={!onToggle} onChange={() => onToggle?.(i)} />
                <span dangerouslySetInnerHTML={md(k)} />
              </label>
            </li>
          ))}
        </ul>
      </div>

      {!graded ? (
        <div className="grade-row">
          <span className="muted small">How did you do?</span>
          {GRADES.map((g) => (
            <button key={g.id} className={`chip grade-${g.id}`} disabled={busy} onClick={() => onGrade?.(g.id)}>
              {g.label} <kbd>{g.key}</kbd>
            </button>
          ))}
        </div>
      ) : (
        <>
          <div className="verdict">
            <strong>{GRADES.find((g) => g.id === graded.selfGrade)!.label}</strong>
            <p className="verdict-note">
              {graded.selfGrade === "got_it"
                ? "Explaining it yourself is what makes it stick."
                : graded.selfGrade === "partial"
                  ? "Close. The key points you missed are what to add next time."
                  : "Now that you've seen the model answer, try saying it back to yourself once before moving on."}
            </p>
          </div>
          <MyHooks courseId={courseId} questionId={questionId} />
          <details className="more">
            <summary>More detail</summary>
            <div className="fb-block">
              <h3>Concept</h3>
              <p>
                <strong>{concept.name}</strong> · {concept.unit}
                {concept.summary && (
                  <>
                    <br />
                    <span dangerouslySetInnerHTML={md(concept.summary)} />
                  </>
                )}
              </p>
            </div>
            <div className="fb-block">
              <h3>Source</h3>
              <ul className="sources">
                {sources.map((s, i) => (
                  <li key={i}>
                    {s.role === "supporting" && <span className="tag tag-supporting">supporting</span>} {s.text}
                  </li>
                ))}
              </ul>
            </div>
          </details>
          <div className="fb-actions">
            <FlagButton courseId={courseId} questionId={questionId} attemptId={graded.attemptId} />
            {onNext && (
              <button ref={nextRef} className="primary" onClick={onNext}>
                {nextLabel} <kbd>↵</kbd>
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/** Answer options. Right-click or the ✕ button crosses an option out (exam-paper style); it can still be chosen. */
export function OptionList({
  options,
  choice,
  stateOf,
  onChoose,
  crossed,
  onCross,
  result,
}: {
  options: Presented["options"];
  choice: string | null;
  stateOf: (id: string) => string;
  onChoose?: (id: string) => void;
  crossed: string[];
  onCross?: (id: string) => void;
  result: AnyResult | null;
}) {
  return (
    <div className="options" role="radiogroup">
      {options.map((o) => {
        const isCrossed = crossed.includes(o.id);
        return (
          <div key={o.id} className="option-row">
            <button
              role="radio"
              aria-checked={choice === o.id}
              className={`option ${stateOf(o.id)} ${isCrossed ? "crossed" : ""}`}
              disabled={!onChoose}
              onClick={() => onChoose?.(o.id)}
              onContextMenu={(e) => {
                if (!onCross) return;
                e.preventDefault();
                onCross(o.id);
              }}
            >
              <span className="letter">{o.letter}</span>
              <span className="option-text" dangerouslySetInnerHTML={md(o.text)} />
              {result && !isRecall(result) && o.id === result.correctOptionId && <span className="mark">✓</span>}
              {result && !isRecall(result) && !result.correct && o.id === result.chosenOptionId && <span className="mark">✗</span>}
            </button>
            {onCross && (
              <button
                className={`strike ${isCrossed ? "on" : ""}`}
                aria-pressed={isCrossed}
                aria-label={`${isCrossed ? "Restore" : "Cross out"} option ${o.letter}`}
                title={`${isCrossed ? "Restore" : "Cross out"} ${o.letter} (Shift+${o.letter})`}
                onClick={() => onCross(o.id)}
                tabIndex={-1}
              >
                <StrikeLabel letter={o.letter} crossed={isCrossed} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** What the cross-out button shows: ✕ (or ↺ to restore) beside the option's letter, so you can tell which one it acts on. */
export function StrikeLabel({ letter, crossed }: { letter: string; crossed: boolean }) {
  return (
    <>
      <span aria-hidden>{crossed ? "↺" : "✕"}</span>
      <span className="strike-letter" aria-hidden>
        {letter}
      </span>
    </>
  );
}

/** Timed study: the question count so far and a countdown; the bar fills as the time runs out.
 *  The timer is hidden by default; "Show timer" brings it back (remembered in this browser). "Time's up" always shows. */
/** Shown in place of the question while a timed session is paused. */
function PausedCard({ onResume }: { onResume: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  return (
    <section className="card paused-card">
      <h2>Paused</h2>
      <p className="muted small">The clock is stopped and this time isn't counted. The question is hidden until you come back.</p>
      <button ref={ref} className="primary" onClick={onResume}>
        Resume <kbd>↵</kbd>
      </button>
    </section>
  );
}

function TimedProgress({
  position,
  timer,
  onEnd,
  onPause,
}: {
  position: number;
  timer: { minutes: number; endsAt: string; pausedAt: string | null };
  onEnd: () => void;
  onPause: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [hidden, setHiddenState] = useState(() => {
    try {
      return localStorage.getItem("tested.hideTimer") !== "0"; // hidden unless you've chosen to show it
    } catch {
      return true;
    }
  });
  const setHidden = (h: boolean) => {
    setHiddenState(h);
    try {
      localStorage.setItem("tested.hideTimer", h ? "1" : "0");
    } catch {}
  };
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const total = timer.minutes * 60_000;
  const paused = !!timer.pausedAt;
  // While paused the clock reads as it did when you paused.
  const left = Math.max(0, Date.parse(timer.endsAt) - (paused ? Date.parse(timer.pausedAt!) : now));
  const mmss = `${Math.floor(left / 60_000)}:${String(Math.floor((left % 60_000) / 1000)).padStart(2, "0")}`;
  return (
    <>
      <div className="progress-row">
        <span className="muted small">
          Question {position}
          {paused ? (
            <>
              {" · "}
              <span className="timer-paused">Paused{!hidden && ` with ${mmss} left`}</span>
            </>
          ) : left <= 0 ? (
            <>
              {" · "}
              <span className="timer-up">Time's up: finish this question</span>
            </>
          ) : (
            !hidden && (
              <>
                {" · "}
                <span className="timer-left">{mmss} left</span>
              </>
            )
          )}
        </span>
        <span className="progress-actions">
          {left > 0 && (
            <button className="linkish small" onClick={() => setHidden(!hidden)}>
              {hidden ? "Show timer" : "Hide timer"}
            </button>
          )}
          {(left > 0 || paused) && (
            <button className="linkish small" onClick={onPause}>
              {paused ? "Resume" : "Pause"}
            </button>
          )}
          <button className="linkish small" onClick={onEnd}>
            End session
          </button>
        </span>
      </div>
      {!hidden && (
        <div className="progress" title={`${timer.minutes}-minute session`}>
          <div style={{ width: `${((total - left) / total) * 100}%` }} />
        </div>
      )}
    </>
  );
}

/**
 * Write what you missed: after a typed answer you missed or only partly got, a fresh page asks you to
 * write the missing parts from memory, then shows them to check against. Nothing here is saved or scored.
 */
function RewriteCard({
  prompt,
  missed,
  checked,
  text,
  onText,
  onCheck,
  onNext,
}: {
  prompt: string;
  missed: string[];
  checked: boolean;
  text: string;
  onText: (t: string) => void;
  onCheck: () => void;
  onNext: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    if (checked) nextRef.current?.focus({ preventScroll: true });
  }, [checked]);
  return (
    <article className="card question recall rewrite">
      <div className="badges">
        <span className="tag tag-retest">Write what you missed</span>
        <span className="tag tag-neutral">Not saved · not scored</span>
      </div>
      <p className="muted small rewrite-of">
        From: <span dangerouslySetInnerHTML={md(prompt)} />
      </p>
      <p className="stem">Without looking back, write the parts you missed, in your own words.</p>
      <textarea
        ref={ref}
        className="recall-input"
        rows={6}
        placeholder="What did the model answer have that yours didn't?"
        value={text}
        readOnly={checked}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            checked ? onNext() : onCheck();
          }
        }}
      />
      {checked && (
        <div className="fb-block">
          <h3>What you missed</h3>
          <ul className="rewrite-missed">
            {missed.map((k, i) => (
              <li key={i} dangerouslySetInnerHTML={md(k)} />
            ))}
          </ul>
        </div>
      )}
      <div className="answer-bar">
        {checked ? (
          <span className="muted small">Compare, then move on. This page isn't kept.</span>
        ) : (
          <button className="linkish small" onClick={onNext}>
            Skip
          </button>
        )}
        {checked ? (
          <button ref={nextRef} className="primary push-right" onClick={onNext}>
            Next <kbd>↵</kbd>
          </button>
        ) : (
          <button className="primary push-right" onClick={onCheck}>
            Check <kbd>{isMac ? "⌘↵" : "Ctrl↵"}</kbd>
          </button>
        )}
      </div>
    </article>
  );
}
