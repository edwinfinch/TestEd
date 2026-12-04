import { useEffect, useState } from "react";
import { api, type CourseInfo, type ExamInfo, type Overview } from "./api.ts";
import { go } from "./App.tsx";
import { storeKey as mockStoreKey } from "./Mock.tsx";
import { CompleteExam, EstimateLine, PendingGrade } from "./Results.tsx";

const SIZES = [10, 20, 30, 40];
const MINUTES = [10, 20, 30, 45, 60];
type Kind = "daily" | "focused" | "new";
const KINDS: { id: Kind; label: string; hint: string }[] = [
  { id: "daily", label: "Daily review", hint: "What's due, then new concepts, mixed across lectures. The default." },
  { id: "focused", label: "Focused study", hint: "Chosen lectures only: due first, then your weakest, then new." },
  { id: "new", label: "New material", hint: "Only concepts you haven't seen yet, from chosen lectures." },
];
export const pctText = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(x * 100)}%`);
/** 0 → "0m", 4_500_000 → "1h 15m". */
export const durationText = (ms: number) => {
  if (ms > 0 && ms < 30_000) return "<1m";
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function coverageLines(exam: ExamInfo): string[] {
  const lines: string[] = [];
  const kinds = [...new Set(exam.units.map((u) => u.kind))];
  for (const kind of kinds) {
    const units = exam.units.filter((u) => u.kind === kind);
    if (!units.some((u) => u.tested)) {
      lines.push(`${kind[0].toUpperCase()}${kind.slice(1)}s: supporting only (not tested)`);
      continue;
    }
    const seeded = units.filter((u) => u.concepts > 0).length;
    const planned = units.filter((u) => u.status === "planned").map((u) => u.id);
    lines.push(
      `${seeded} of ${plural(units.length, kind)} seeded` + (planned.length ? ` · ${planned.join(", ")} planned` : ""),
    );
  }
  return lines;
}

/** Exams you haven't marked complete: the only ones you can study for. */
const openExams = (c: CourseInfo) => c.exams.filter((e) => !e.result);

function daysText(d: number) {
  if (d < 0) return "past";
  if (d === 0) return "today";
  if (d === 1) return "tomorrow";
  return `in ${d} days`;
}

export function Home() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [courseId, setCourseId] = useState<string | null>(null);
  const [examId, setExamId] = useState<string | null>(null);
  const [size, setSize] = useState<number>(20);
  const [custom, setCustom] = useState("");
  // Session length by number of questions, or timed study: questions until the minutes run out.
  const [lengthMode, setLengthModeState] = useState<"questions" | "minutes">(() => {
    try {
      return localStorage.getItem("tested.lengthMode") === "minutes" ? "minutes" : "questions";
    } catch {
      return "questions";
    }
  });
  const setLengthMode = (m: "questions" | "minutes") => {
    setLengthModeState(m);
    try {
      localStorage.setItem("tested.lengthMode", m);
    } catch {}
  };
  const [minutes, setMinutes] = useState<number>(30);
  const [customMinutes, setCustomMinutes] = useState("");
  const [busy, setBusy] = useState(false);
  const [showUnits, setShowUnits] = useState(false);
  const [kind, setKind] = useState<Kind>("daily");
  const [chosenUnits, setChosenUnits] = useState<string[]>([]);
  const [mockSize, setMockSize] = useState("50");
  const [showMockSize, setShowMockSize] = useState(false);

  const startMock = async () => {
    if (!exam) return;
    if (exam.openMockId) return go(`/mock/${exam.openMockId}`);
    if (!mockSizeOk) return;
    setBusy(true);
    try {
      const r = await api.startMock(course!.id, exam.id, Number(mockSize));
      go(`/mock/${r.sessionId}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const discardMock = async () => {
    const id = exam?.openMockId;
    if (!id || !confirm("Discard your unfinished mock exam? Its answers are thrown away and nothing is recorded.")) return;
    try {
      await api.discardMock(id);
      try {
        localStorage.removeItem(mockStoreKey(id));
      } catch {
        /* ignore */
      }
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const load = () =>
    api
      .overview()
      .then((d) => {
        setData(d);
        // Open the course you used last; otherwise the one with the nearest upcoming exam.
        let remembered: string | null = null;
        try {
          remembered = localStorage.getItem("tested.course");
        } catch {
          /* storage can be unavailable */
        }
        const soonest = (x: CourseInfo) => Math.min(...openExams(x).filter((e) => e.daysLeft >= 0).map((e) => e.daysLeft), 9999);
        const c =
          d.courses.find((x) => x.id === courseId) ??
          d.courses.find((x) => x.id === remembered) ??
          d.courses.slice().sort((a, b) => soonest(a) - soonest(b))[0];
        if (c) {
          setCourseId(c.id);
          const open = openExams(c);
          const upcoming = open.filter((e) => e.daysLeft >= 0).sort((a, b) => a.daysLeft - b.daysLeft)[0] ?? open[0];
          setExamId((prev) => (open.some((e) => e.id === prev) ? prev : (upcoming?.id ?? null)));
          if (!custom) setSize(c.defaultSize);
        }
      })
      .catch((e) => setError(e.message));

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const course: CourseInfo | undefined = data?.courses.find((c) => c.id === courseId);
  const exam = course?.exams.find((e) => e.id === examId && !e.result);
  // Each exam's mock defaults to the length you chose last time for it (50 before your first).
  useEffect(() => {
    if (!exam) return;
    setMockSize(String(exam.mockDefaultSize));
    setShowMockSize(false);
  }, [courseId, examId, exam?.mockDefaultSize]);
  const mockSizeOk = /^\d+$/.test(mockSize) && Number(mockSize) >= 1 && Number(mockSize) <= 200;
  const effectiveSize = custom ? Number(custom) : size;
  const effectiveMinutes = customMinutes ? Number(customMinutes) : minutes;
  const timed = lengthMode === "minutes";
  const sizeOk = timed
    ? Number.isInteger(effectiveMinutes) && effectiveMinutes >= 1 && effectiveMinutes <= 240
    : Number.isInteger(effectiveSize) && effectiveSize >= 1 && effectiveSize <= 200;
  const importErrors = data?.import.results.filter((r) => !r.ok) ?? [];

  async function start() {
    if (!course || !exam || !sizeOk) return;
    setBusy(true);
    setError(null);
    try {
      const units = kind === "daily" ? undefined : chosenUnits.filter((u) => exam.units.some((x) => x.id === u));
      const s = await api.startSession(course.id, exam.id, timed ? 0 : effectiveSize, kind, units, timed ? effectiveMinutes : undefined);
      if (s.note) sessionStorage.setItem(`note-${s.sessionId}`, s.note);
      go(`/session/${s.sessionId}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  async function reimport() {
    setBusy(true);
    setError(null);
    try {
      await api.reimport();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <div className="page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;

  return (
    <div className="page">
      {importErrors.map((r) => (
        <div className="banner banner-error" key={r.courseId}>
          <strong>{r.courseId}: the question bank didn't load.</strong> Run <code>npm run validate -- {r.courseId}</code> for details.
          <ul>
            {r.errors.slice(0, 5).map((e, i) => (
              <li key={i}>
                {e.where}: {e.message}
              </li>
            ))}
          </ul>
        </div>
      ))}

      {!data.courses.length && (
        <div className="card">
          <h2>No courses yet</h2>
          <p className="muted">Add a course folder under <code>courses/</code> with a <code>course.json</code>, then reload the question bank.</p>
        </div>
      )}

      {data.courses.length > 1 && (
        <section className="section">
          <h2 className="label">Course</h2>
          <div className="chips">
            {data.courses.map((c) => (
              <button
                key={c.id}
                className={`chip ${c.id === courseId ? "on" : ""}`}
                onClick={() => {
                  setCourseId(c.id);
                  setExamId(openExams(c).filter((e) => e.daysLeft >= 0).sort((a, b) => a.daysLeft - b.daysLeft)[0]?.id ?? openExams(c)[0]?.id ?? null);
                  setChosenUnits([]);
                  try {
                    localStorage.setItem("tested.course", c.id);
                  } catch {
                    /* ignore */
                  }
                }}
              >
                {c.name}
              </button>
            ))}
          </div>
        </section>
      )}

      {course && (
        <>
          <section className="section">
            <h1 className="course-name">{course.name}</h1>
            {course.exams
              .filter((e) => e.result && e.result.grade == null)
              .map((e) => (
                <PendingGrade key={e.id} courseId={course.id} exam={e} onDone={load} />
              ))}
            <h2 className="label">Exam</h2>
            {!openExams(course).length && (
              <p className="muted">
                Every exam in this course is complete. Your results are in <a href="#/history">History and Statistics</a>.
              </p>
            )}
            <div className="exam-list">
              {openExams(course).map((e) => (
                <button key={e.id} className={`exam ${e.id === examId ? "on" : ""}`} onClick={() => setExamId(e.id)}>
                  <div className="exam-head">
                    <span className="exam-name">{e.name}</span>
                    <span className="exam-date">
                      {new Date(e.date + "T00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })} · {daysText(e.daysLeft)}
                    </span>
                  </div>
                  <div className="exam-meta">
                    {coverageLines(e).map((l) => (
                      <div key={l}>{l}</div>
                    ))}
                    <div>{plural(e.testedQuestions, "question")} in the bank</div>
                    <LastScore exam={e} />
                    <ExamStats exam={e} />
                    {e.units.some((u) => u.sourceChanged) && (
                      <div className="warn-text">Slides changed since seeding: {e.units.filter((u) => u.sourceChanged).map((u) => u.id).join(", ")}</div>
                    )}
                  </div>
                </button>
              ))}
            </div>
            {exam && (
              <>
                {exam.daysLeft <= 0 && (
                  <CompleteExam
                    key={`prompt-${exam.id}`}
                    courseId={course.id}
                    exam={exam}
                    onDone={load}
                    prompt={exam.daysLeft === 0 ? `${exam.name} is today. Once you've written it:` : `${exam.name} was on ${new Date(exam.date + "T00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })}. Done with it?`}
                  />
                )}
                <div className="exam-links">
                  <a className="linkish" href={`#/progress/${course.id}/${exam.id}`}>
                    View progress →
                  </a>
                  <button className="linkish" onClick={() => setShowUnits((v) => !v)}>
                    {showUnits ? "Hide" : "Show"} units
                  </button>
                  {exam.daysLeft > 0 && <CompleteExam key={`link-${exam.id}`} courseId={course.id} exam={exam} onDone={load} />}
                </div>
                {showUnits && (
                  <table className="units">
                    <tbody>
                      {exam.units.map((u) => (
                        <tr key={u.id}>
                          <td>{u.label}</td>
                          <td>
                            <span className={`tag tag-${u.tested ? "tested" : "supporting"}`}>{u.tested ? "tested" : "supporting"}</span>
                            {u.status !== "complete" && <span className="tag tag-planned">{u.status}</span>}
                          </td>
                          <td className="num">{u.tested ? `${u.concepts} concepts · ${u.questions} q` : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </>
            )}
          </section>

          {exam && (
          <>
          <section className="section">
            <h2 className="label">Session type</h2>
            <div className="chips">
              {KINDS.map((k) => (
                <button key={k.id} className={`chip ${kind === k.id ? "on" : ""}`} onClick={() => setKind(k.id)}>
                  {k.label}
                </button>
              ))}
            </div>
            <p className="muted small">{KINDS.find((k) => k.id === kind)!.hint}</p>
            {kind !== "daily" && exam && (
              <div className="chips unit-chips">
                {exam.units
                  .filter((u) => u.tested && u.concepts > 0)
                  .map((u) => (
                    <button
                      key={u.id}
                      className={`chip small ${chosenUnits.includes(u.id) ? "on" : ""}`}
                      title={u.label}
                      onClick={() => setChosenUnits((cur) => (cur.includes(u.id) ? cur.filter((x) => x !== u.id) : [...cur, u.id]))}
                    >
                      {u.label.replace(/^Lecture (\d+) \((.*)\)$/, "L$1 · $2")}
                    </button>
                  ))}
                <span className="muted small">{chosenUnits.length ? "" : "None chosen = all lectures"}</span>
              </div>
            )}
          </section>

          <section className="section">
            <div className="label-row">
              <h2 className="label">Session length</h2>
              <div className="segmented" role="group" aria-label="Session length by">
                <button className={lengthMode === "questions" ? "on" : ""} onClick={() => setLengthMode("questions")}>
                  Questions
                </button>
                <button className={lengthMode === "minutes" ? "on" : ""} onClick={() => setLengthMode("minutes")}>
                  Minutes
                </button>
              </div>
            </div>
            {timed ? (
              <>
                <div className="chips">
                  {MINUTES.map((n) => (
                    <button key={n} className={`chip ${!customMinutes && minutes === n ? "on" : ""}`} onClick={() => { setCustomMinutes(""); setMinutes(n); }}>
                      {n} min
                    </button>
                  ))}
                  <input
                    className={`chip-input ${customMinutes ? "on" : ""}`}
                    inputMode="numeric"
                    placeholder="Other"
                    value={customMinutes}
                    onChange={(e) => setCustomMinutes(e.target.value.replace(/\D/g, "").slice(0, 3))}
                    onKeyDown={(e) => e.key === "Enter" && start()}
                    aria-label="Custom number of minutes"
                  />
                </div>
                <p className="muted small">Questions keep coming until the time is up. You finish the question you're on when it runs out.</p>
              </>
            ) : (
              <>
                <div className="chips">
                  {SIZES.map((n) => (
                    <button key={n} className={`chip ${!custom && size === n ? "on" : ""}`} onClick={() => { setCustom(""); setSize(n); }}>
                      {n}
                    </button>
                  ))}
                  <input
                    className={`chip-input ${custom ? "on" : ""}`}
                    inputMode="numeric"
                    placeholder="Other"
                    value={custom}
                    onChange={(e) => setCustom(e.target.value.replace(/\D/g, "").slice(0, 3))}
                    onKeyDown={(e) => e.key === "Enter" && start()}
                    aria-label="Custom session size"
                  />
                </div>
                <p className="muted small">Missed concepts come back a few questions later, so a session can run a little longer than this.</p>
              </>
            )}
          </section>

          {error && <p className="error">{error}</p>}
          <button className="primary big" disabled={busy || !exam || !sizeOk || !exam.testedQuestions} onClick={start}>
            Start {KINDS.find((k) => k.id === kind)!.label.toLowerCase()} · {sizeOk ? (timed ? `${effectiveMinutes} minutes` : `${effectiveSize} questions`) : "?"}
          </button>

          {exam && exam.testedQuestions > 0 && (
            <section className="section mock-cta">
              <h2 className="label">Mock exam</h2>
              <p className="muted small">A full paper in the exam's mix, on one page, marked at the end.</p>
              <GoalVsMock courseId={course.id} exam={exam} onSaved={load} />
              <EstimateLine estimate={exam.estimate} goal={exam.goal} />
              {exam.openMockId ? (
                <div className="mock-row">
                  <button className="secondary big" disabled={busy} onClick={startMock}>
                    Resume mock exam
                  </button>
                  <button className="linkish small" onClick={discardMock}>
                    Discard it
                  </button>
                </div>
              ) : (
                <div className="mock-start">
                  <button className="secondary big" disabled={busy || !mockSizeOk} onClick={startMock}>
                    Start mock exam · {mockSizeOk ? Number(mockSize) : "?"} questions
                  </button>
                  {showMockSize ? (
                    <label className="mock-size muted small">
                      Number of questions
                      <input
                        className={`chip-input ${mockSizeOk ? "on" : ""}`}
                        inputMode="numeric"
                        autoFocus
                        value={mockSize}
                        onChange={(e) => setMockSize(e.target.value.replace(/\D/g, "").slice(0, 3))}
                        onKeyDown={(e) => e.key === "Enter" && startMock()}
                        aria-label="Mock exam length"
                      />
                      <span>1–200</span>
                    </label>
                  ) : (
                    <button className="linkish small mock-size" onClick={() => setShowMockSize(true)}>
                      Set amount of questions
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
          </>
          )}
        </>
      )}

      <footer className="home-foot">
        <button className="linkish" onClick={reimport} disabled={busy}>
          Reload question bank
        </button>
        <span className="muted small">
          Last loaded {new Date(data.import.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
          {course && course.openFlags > 0 && ` · ${plural(course.openFlags, "flagged question")} waiting for a fix`}
          {data.app && ` · TestEd ${data.app.version}`}
        </span>
      </footer>
    </div>
  );
}

function LastScore({ exam }: { exam: ExamInfo }) {
  const last = exam.lastSession;
  if (!last) return <div className="exam-score muted">Not practised yet</div>;
  const prev = exam.previousSession;
  const delta = prev ? Math.round((last.pct - prev.pct) * 100) : null;
  const when = new Date(last.at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const avg = exam.recentAverage;
  return (
    <div className="exam-score">
      <span className="pct">{Math.round(last.pct * 100)}%</span>
      <span className="muted">
        last session ({last.correct}/{last.total} first try, {when})
      </span>
      {delta != null && delta !== 0 && (
        <span className={delta > 0 ? "up" : "down"}>
          {delta > 0 ? "▲" : "▼"} {Math.abs(delta)}
        </span>
      )}
      {avg && (
        <span
          className="recent-avg"
          title={`All first-try answers from your last ${avg.sessions} sessions together (${avg.correct}/${avg.total}), so a short session counts for less than a long one.`}
        >
          <span className="pct">{Math.round(avg.pct * 100)}%</span>
          <span className="muted">
            last {avg.sessions} sessions ({avg.correct}/{avg.total})
          </span>
        </span>
      )}
    </div>
  );
}

function ExamStats({ exam }: { exam: ExamInfo }) {
  const p = exam.progress;
  if (!p.concepts) return null;
  return (
    <div className="exam-stats">
      <span>
        <strong>{p.dueNow}</strong> due today
      </span>
      <span>
        <strong>{p.unseen}</strong> not seen yet
      </span>
      <span title="Predicted share of concepts you'd recall on exam day if you stopped studying now. Unseen concepts count as 0.">
        <strong>{pctText(p.examRecall)}</strong> exam-day recall{p.complete ? "" : "*"}
      </span>
      {p.studyMs > 0 && (
        <span title="Time spent in sessions and mock exams for this exam (including reading feedback and the breaks after them; gaps over 5 minutes count as 5, paused time not at all), plus study time you logged.">
          <strong>{durationText(p.studyMs)}</strong> studied
        </span>
      )}
    </div>
  );
}

/** Your grade goal for this exam beside your latest mock score, with a bar: the fill is the mock, the tick is the goal. */
function GoalVsMock({ courseId, exam, onSaved }: { courseId: string; exam: ExamInfo; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const goal = exam.goal;
  const last = exam.lastMock;
  const textOk = /^\d{1,3}$/.test(text) && Number(text) >= 1 && Number(text) <= 100;

  const save = async (value: number | null) => {
    try {
      await api.setGoal(courseId, exam.id, value);
      setEditing(false);
      setError(null);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const edit = () => {
    setText(goal != null ? String(Math.round(goal * 100)) : "");
    setEditing(true);
  };

  const gap = goal != null && last ? Math.round(last.pct * 100) - Math.round(goal * 100) : null;
  const lastWhen = last && new Date(last.at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return (
    <div className="goal">
      {editing ? (
        <div className="goal-edit">
          <label className="small">
            Grade goal{" "}
            <input
              className={`chip-input ${textOk ? "on" : ""}`}
              inputMode="numeric"
              autoFocus
              value={text}
              placeholder="80"
              onChange={(e) => setText(e.target.value.replace(/\D/g, "").slice(0, 3))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && textOk) save(Number(text) / 100);
                if (e.key === "Escape") setEditing(false);
              }}
              aria-label="Grade goal in percent"
            />{" "}
            %
          </label>
          <button className="chip small" disabled={!textOk} onClick={() => save(Number(text) / 100)}>
            Save
          </button>
          {goal != null && (
            <button className="linkish small" onClick={() => save(null)}>
              Remove goal
            </button>
          )}
          <button className="linkish small" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </div>
      ) : goal == null ? (
        <div className="goal-line small">
          <span className="muted">{last ? `Last mock: ${pctText(last.pct)} on ${lastWhen}.` : "No mock exam yet."}</span>
          <button className="linkish small" onClick={edit}>
            Set a grade goal
          </button>
        </div>
      ) : (
        <>
          <div className="goal-line small">
            <span>
              Goal <strong>{pctText(goal)}</strong>
              {last ? (
                <>
                  {" "}
                  · last mock <strong>{pctText(last.pct)}</strong> <span className="muted">({lastWhen})</span>
                </>
              ) : (
                <span className="muted"> · no mock exam yet</span>
              )}
            </span>
            {gap != null && (
              <span className={gap >= 0 ? "up" : "down"}>{gap >= 0 ? `Goal met${gap > 0 ? ` (+${gap})` : ""}` : `${-gap} points to go`}</span>
            )}
            <button className="linkish small" onClick={edit}>
              Change
            </button>
          </div>
          {last && (
            <div className="goal-track" aria-hidden>
              <div className={`goal-fill ${gap != null && gap >= 0 ? "tone-good" : "tone-ok"}`} style={{ width: `${Math.min(100, last.pct * 100)}%` }} />
              <div className="goal-tick" style={{ left: `${goal * 100}%` }} />
            </div>
          )}
        </>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
