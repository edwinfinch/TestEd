import { useEffect, useState } from "react";
import { api, type CourseInfo, type ExamInfo, type Overview } from "./api.ts";
import { go } from "./App.tsx";

const SIZES = [10, 20, 30, 40];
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

  const load = () =>
    api
      .overview()
      .then((d) => {
        setData(d);
        const c = d.courses.find((x) => x.id === courseId) ?? d.courses[0];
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
  const effectiveSize = custom ? Number(custom) : size;
  const sizeOk = Number.isInteger(effectiveSize) && effectiveSize >= 1 && effectiveSize <= 200;
  const importErrors = data?.import.results.filter((r) => !r.ok) ?? [];

  async function start() {
    if (!course || !exam || !sizeOk) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api.startSession(course.id, exam.id, effectiveSize);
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
              <button key={c.id} className={`chip ${c.id === courseId ? "on" : ""}`} onClick={() => { setCourseId(c.id); setExamId(c.exams[0]?.id ?? null); }}>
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
                    {e.units.some((u) => u.sourceChanged) && (
                      <div className="warn-text">Slides changed since seeding: {e.units.filter((u) => u.sourceChanged).map((u) => u.id).join(", ")}</div>
                    )}
                  </div>
                </button>
              ))}
            </div>
            {exam && (
              <>
                <button className="linkish" onClick={() => setShowUnits((v) => !v)}>
                  {showUnits ? "Hide" : "Show"} units
                </button>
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
            Start practice · {sizeOk ? effectiveSize : "?"} questions
          </button>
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
