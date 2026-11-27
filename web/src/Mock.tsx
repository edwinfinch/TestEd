import { useEffect, useMemo, useRef, useState } from "react";
import { api, type MockPaper } from "./api.ts";
import { go } from "./App.tsx";
import { durationText, pctText } from "./Home.tsx";
import { md } from "./md.ts";
import { MyHooks } from "./MyHooks.tsx";

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII"];
type Answer = { response: string | null; unsure: boolean; crossed: string[] };
type Answers = Record<string, Answer>;
const EMPTY: Answer = { response: null, unsure: false, crossed: [] };

// Answers in progress live in this browser until you submit, so a refresh doesn't lose them.
export const storeKey = (id: number) => `tested.mock.${id}`;
function loadAnswers(id: number): Answers {
  try {
    return JSON.parse(localStorage.getItem(storeKey(id)) ?? "{}");
  } catch {
    return {};
  }
}
function saveAnswers(id: number, a: Answers) {
  try {
    localStorage.setItem(storeKey(id), JSON.stringify(a));
  } catch {
    /* storage can be unavailable */
  }
}

/** A mock exam: the whole paper on one scrollable page, in an exam-paper typeface, marked at the end. */
export function MockExam({ sessionId }: { sessionId: number }) {
  const [paper, setPaper] = useState<MockPaper | null>(null);
  const [answers, setAnswers] = useState<Answers>(() => loadAnswers(sessionId));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => {
    api.mock(sessionId).then(setPaper).catch((e) => setError(e.message));
  }, [sessionId]);
  useEffect(() => {
    if (paper?.submitted) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [paper?.submitted]);

  const update = (qid: string, f: (a: Answer) => Answer) =>
    setAnswers((all) => {
      const next = { ...all, [qid]: f(all[qid] ?? EMPTY) };
      saveAnswers(sessionId, next);
      return next;
    });

  const answered = paper ? paper.items.filter((it) => answers[it.questionId]?.response).length : 0;

  const discard = async () => {
    if (!confirm("Discard this mock exam? Your answers on it are thrown away and nothing is recorded.")) return;
    try {
      await api.discardMock(sessionId);
      try {
        localStorage.removeItem(storeKey(sessionId));
      } catch {
        /* ignore */
      }
      go("/");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const submit = async () => {
    if (!paper) return;
    const left = paper.items.length - answered;
    if (!confirm(left ? `${left} question${left === 1 ? " is" : "s are"} unanswered and will be marked wrong. Hand in anyway?` : "Hand in your paper?")) return;
    setBusy(true);
    try {
      const r = await api.submitMock(
        sessionId,
        paper.items.map((it) => ({ questionId: it.questionId, response: answers[it.questionId]?.response ?? null, unsure: !!answers[it.questionId]?.unsure })),
      );
      try {
        localStorage.removeItem(storeKey(sessionId));
      } catch {
        /* ignore */
      }
      setPaper(r);
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!paper) return <div className="page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;

  const elapsed = (paper.endedAt ? Date.parse(paper.endedAt) : nowMs) - Date.parse(paper.startedAt);
  const limitMs = paper.minutes ? paper.minutes * 60_000 : null;
  const clock = (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h ? `${h}:` : ""}${String(m).padStart(h ? 2 : 1, "0")}:${String(s % 60).padStart(2, "0")}`;
  };

  return (
    <div className="page mock">
      {!paper.submitted && (
        <div className="mock-bar">
          <span>
            {answered}/{paper.items.length} answered ·{" "}
            <button className="linkish small" onClick={discard}>
              Discard
            </button>
          </span>
          <span className={limitMs && elapsed > limitMs ? "over" : ""}>
            {limitMs ? (elapsed > limitMs ? `${clock(elapsed - limitMs)} over time` : `${clock(limitMs - elapsed)} left`) : `${clock(elapsed)} elapsed`}
          </span>
        </div>
      )}

      <header className="mock-head">
        <div className="mock-course">{paper.courseName}</div>
        <h1>{paper.examName}: Mock Exam</h1>
        {!paper.submitted && (
          <p className="mock-instructions">
            {paper.items.length} multiple-choice questions. Choose the <em>one best</em> answer for each. Right-click an option (or use its ✕) to cross it
            out. Tick <em>not sure</em> on any answer you're guessing at, so the results can show how well-calibrated you are. Hand in at the end.
          </p>
        )}
      </header>

      {paper.result && <MockResults paper={paper} elapsed={elapsed} />}

      <ol className="mock-questions">
        {paper.items.map((it) => (
          <MockQuestion
            key={it.questionId}
            item={it}
            answer={answers[it.questionId] ?? EMPTY}
            onAnswer={paper.submitted ? undefined : (f) => update(it.questionId, f)}
            courseId={paper.courseId}
          />
        ))}
      </ol>

      {error && <p className="error">{error}</p>}
      {paper.submitted ? (
        <div className="mock-end">
          <button className="primary big" onClick={() => go("/")}>
            Back to home
          </button>
        </div>
      ) : (
        <div className="mock-end">
          <p className="muted small">
            {answered}/{paper.items.length} answered
          </p>
          <button className="primary big" disabled={busy} onClick={submit}>
            Hand in paper
          </button>
          <button className="linkish small" onClick={discard}>
            Discard this mock exam
          </button>
        </div>
      )}
    </div>
  );
}

function MockResults({ paper, elapsed }: { paper: MockPaper; elapsed: number }) {
  const r = paper.result!;
  const wrongFirst = useMemo(() => paper.items.filter((it) => it.marked && !it.marked.correct).map((it) => it.n), [paper]);
  return (
    <section className="mock-results">
      <div className="mock-score">
        <span className="pct">{pctText(r.pct)}</span>
        <span>
          {r.correct} of {r.total} correct · {durationText(elapsed)}
        </span>
      </div>
      <p className="small">
        {r.predictedExamRecall != null && (
          <>
            Predicted exam-day recall when you started: <strong>{pctText(r.predictedExamRecall)}</strong>. Note both numbers, then your real mark after
            the exam, to learn which one to trust.{" "}
          </>
        )}
        {r.unsure > 0 && (
          <>
            You marked {r.unsure} answer{r.unsure === 1 ? "" : "s"} as not sure and got {r.unsureCorrect} of those right.{" "}
          </>
        )}
        {r.blank > 0 && <>{r.blank} left blank. </>}
      </p>
      <table className="mock-units">
        <tbody>
          {r.byUnit.map((u) => (
            <tr key={u.unitId}>
              <td>{u.label}</td>
              <td className="num">
                {u.correct}/{u.total}
              </td>
              <td className="num">{pctText(u.correct / u.total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {wrongFirst.length > 0 && (
        <p className="small">
          Missed:{" "}
          {wrongFirst.map((n, i) => (
            <span key={n}>
              {i > 0 && ", "}
              <a href={`#q${n}`} onClick={(e) => { e.preventDefault(); document.getElementById(`q${n}`)?.scrollIntoView({ behavior: "smooth" }); }}>
                {n}
              </a>
            </span>
          ))}
          . Each concept you answered now counts as a review in your schedule.
        </p>
      )}
    </section>
  );
}

function MockQuestion({
  item,
  answer,
  onAnswer,
  courseId,
}: {
  item: MockPaper["items"][number];
  answer: Answer;
  onAnswer?: (f: (a: Answer) => Answer) => void;
  courseId: string;
}) {
  const p = item.presented;
  const m = item.marked;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLLIElement>(null);
  const chosen = m ? (m.blank ? null : m.chosenOptionId) : answer.response;
  const state = (id: string) => (!m ? (chosen === id ? "selected" : "") : id === m.correctOptionId ? "correct" : id === chosen ? "wrong" : "");
  const crossed = m ? [] : answer.crossed;

  return (
    <li id={`q${item.n}`} ref={ref} className={`mock-q ${m ? (m.correct ? "is-correct" : "is-wrong") : ""}`}>
      <div className="mock-q-head">
        <span className="mock-n">{item.n}.</span>
        <div className="mock-stem" dangerouslySetInnerHTML={md(p.stem)} />
      </div>
      {p.statements && (
        <ol className="mock-statements">
          {p.statements.map((s, i) => (
            <li key={i}>
              <span className="roman">{ROMAN[i]}.</span> <span dangerouslySetInnerHTML={md(s)} />
            </li>
          ))}
        </ol>
      )}
      <ul className="mock-options">
        {p.options.map((o) => {
          const isCrossed = crossed.includes(o.id);
          return (
            <li key={o.id} className={`${state(o.id)} ${isCrossed ? "crossed" : ""}`}>
              <label
                onContextMenu={(e) => {
                  if (!onAnswer) return;
                  e.preventDefault();
                  onAnswer((a) => ({
                    ...a,
                    crossed: a.crossed.includes(o.id) ? a.crossed.filter((x) => x !== o.id) : [...a.crossed, o.id],
                    response: a.response === o.id ? null : a.response,
                  }));
                }}
              >
                <input
                  type="radio"
                  name={`mq-${item.questionId}`}
                  checked={chosen === o.id}
                  disabled={!onAnswer}
                  onChange={() => onAnswer?.((a) => ({ ...a, response: o.id, crossed: a.crossed.filter((x) => x !== o.id) }))}
                />
                <span className="bubble">{o.letter}</span>
                <span className="mock-opt-text" dangerouslySetInnerHTML={md(o.text)} />
                {m && o.id === m.correctOptionId && <span className="mark">✓</span>}
              </label>
              {onAnswer && (
                <button
                  className={`strike ${isCrossed ? "on" : ""}`}
                  aria-label={`${isCrossed ? "Restore" : "Cross out"} ${o.letter}`}
                  title={`${isCrossed ? "Restore" : "Cross out"} ${o.letter}`}
                  onClick={() =>
                    onAnswer((a) => ({
                      ...a,
                      crossed: a.crossed.includes(o.id) ? a.crossed.filter((x) => x !== o.id) : [...a.crossed, o.id],
                      response: a.response === o.id ? null : a.response,
                    }))
                  }
                >
                  {isCrossed ? "↺" : "✕"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {!m ? (
        <label className="mock-unsure small">
          <input type="checkbox" checked={answer.unsure} disabled={!onAnswer} onChange={(e) => onAnswer?.((a) => ({ ...a, unsure: e.target.checked }))} /> not sure
        </label>
      ) : (
        <div className="mock-marked">
          <div className="small">
            {m.blank ? (
              <strong>Left blank. The answer is {m.correctLetter}.</strong>
            ) : m.correct ? (
              <strong>Correct{m.unsure ? " (you weren't sure)" : ""}</strong>
            ) : (
              <strong>
                You chose {m.chosenLetter}{m.unsure ? " (not sure)" : ""}. The answer is {m.correctLetter}.
              </strong>
            )}{" "}
            <button className="linkish small" onClick={() => setOpen((v) => !v)}>
              {open ? "Hide explanation" : "Why?"}
            </button>
          </div>
          {open && (
            <div className="mock-explain">
              {!m.correct && m.chosenWhy && (
                <p>
                  <em>Why {m.chosenLetter} is wrong:</em> <span dangerouslySetInnerHTML={md(m.chosenWhy)} />
                </p>
              )}
              <p>
                <em>Why {m.correctLetter} is right:</em> <span dangerouslySetInnerHTML={md(m.why)} />
              </p>
              {m.hook && (
                <p>
                  <em>Memory hook:</em> <span dangerouslySetInnerHTML={md(m.hook)} />
                </p>
              )}
              <MyHooks courseId={courseId} questionId={item.questionId} />
              <p className="muted small">
                {m.concept.name} · {m.sources.map((s) => s.text).join("; ")}
              </p>
            </div>
          )}
        </div>
      )}
    </li>
  );
}
