import { useEffect, useState } from "react";
import { api, type CourseInfo, type ExamInfo, type Overview } from "./api.ts";
import { go } from "./App.tsx";
import { storeKey as mockStoreKey } from "./Mock.tsx";

const SIZES = [10, 20, 30, 40];
type Kind = "daily" | "focused" | "new";
const KINDS: { id: Kind; label: string; hint: string }[] = [
  { id: "daily", label: "Daily review", hint: "What's due, then new concepts, mixed across lectures. The default." },
  { id: "focused", label: "Focused study", hint: "Chosen lectures only: due first, then your weakest, then new." },
  { id: "new", label: "New material", hint: "Only concepts you haven't seen yet, from chosen lectures." },
];
export const pctText = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(x * 100)}%`);
/** 0 → "0m", 4_500_000 → "1h 15m". */
export const durationText = (ms: number) => {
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
  const [busy, setBusy] = useState(false);
  const [showUnits, setShowUnits] = useState(false);
  const [kind, setKind] = useState<Kind>("daily");
  const [chosenUnits, setChosenUnits] = useState<string[]>([]);
  const [mockSize, setMockSize] = useState("50");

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
        const soonest = (x: CourseInfo) => Math.min(...x.exams.filter((e) => e.daysLeft >= 0).map((e) => e.daysLeft), 9999);
        const c =
          d.courses.find((x) => x.id === courseId) ??
          d.courses.find((x) => x.id === remembered) ??
          d.courses.slice().sort((a, b) => soonest(a) - soonest(b))[0];
        if (c) {
          setCourseId(c.id);
          const upcoming = c.exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.daysLeft - b.daysLeft)[0] ?? c.exams[0];
          setExamId((prev) => (c.exams.some((e) => e.id === prev) ? prev : (upcoming?.id ?? null)));
          if (!custom) setSize(c.defaultSize);
        }
      })
      .catch((e) => setError(e.message));

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const course: CourseInfo | undefined = data?.courses.find((c) => c.id === courseId);
  const exam = course?.exams.find((e) => e.id === examId);
  const mockSizeOk = /^\d+$/.test(mockSize) && Number(mockSize) >= 1 && Number(mockSize) <= 200;
  const effectiveSize = custom ? Number(custom) : size;
  const sizeOk = Number.isInteger(effectiveSize) && effectiveSize >= 1 && effectiveSize <= 200;
  const importErrors = data?.import.results.filter((r) => !r.ok) ?? [];

  async function start() {
    if (!course || !exam || !sizeOk) return;
    setBusy(true);
    setError(null);
    try {
      const units = kind === "daily" ? undefined : chosenUnits.filter((u) => exam.units.some((x) => x.id === u));
      const s = await api.startSession(course.id, exam.id, effectiveSize, kind, units);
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
                  setExamId(c.exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.daysLeft - b.daysLeft)[0]?.id ?? c.exams[0]?.id ?? null);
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
            <h2 className="label">Exam</h2>
            <div className="exam-list">
              {course.exams.map((e) => (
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
                <div className="exam-links">
                  <a className="linkish" href={`#/progress/${course.id}/${exam.id}`}>
                    View progress →
                  </a>
                  <button className="linkish" onClick={() => setShowUnits((v) => !v)}>
                    {showUnits ? "Hide" : "Show"} units
                  </button>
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
            <h2 className="label">Session size</h2>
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
          </section>

          {error && <p className="error">{error}</p>}
          <button className="primary big" disabled={busy || !exam || !sizeOk || !exam.testedQuestions} onClick={start}>
            Start {KINDS.find((k) => k.id === kind)!.label.toLowerCase()} · {sizeOk ? effectiveSize : "?"} questions
          </button>

          {exam && exam.testedQuestions > 0 && (
            <section className="section mock-cta">
              <h2 className="label">Mock exam</h2>
              <p className="muted small">
                A full paper in the exam's mix, on one page, marked at the end. Take one the morning of the exam to see where you stand.
                {exam.realExamSize && ` The real exam has ${exam.realExamSize} questions.`}
                {exam.lastMock &&
                  ` Last mock: ${pctText(exam.lastMock.pct)} on ${new Date(exam.lastMock.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}.`}
              </p>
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
                <div className="mock-row">
                  <label className="muted small">
                    Questions{" "}
                    <input
                      className={`chip-input ${mockSizeOk ? "on" : ""}`}
                      inputMode="numeric"
                      value={mockSize}
                      onChange={(e) => setMockSize(e.target.value.replace(/\D/g, "").slice(0, 3))}
                      onKeyDown={(e) => e.key === "Enter" && startMock()}
                      aria-label="Mock exam length"
                    />
                  </label>
                  <button className="secondary big" disabled={busy || !mockSizeOk} onClick={startMock}>
                    Start mock exam · {mockSizeOk ? Number(mockSize) : "?"} questions
                  </button>
                </div>
              )}
            </section>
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
        <span title="Time spent in sessions for this exam, including reading feedback. Gaps over 5 minutes count as 5.">
          <strong>{durationText(p.studyMs)}</strong> studied
        </span>
      )}
    </div>
  );
}
