import { useEffect, useState } from "react";
import { api, type Progress } from "./api.ts";
import { go } from "./App.tsx";
import { durationText, pctText } from "./Home.tsx";
import { EstimateLine } from "./Results.tsx";

const TARGET = 0.9;

export function ProgressView({ courseId, examId }: { courseId: string; examId: string }) {
  const [p, setP] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.progress(courseId, examId).then(setP).catch((e) => setError(e.message));
  }, [courseId, examId]);

  async function startDaily() {
    setBusy(true);
    try {
      const s = await api.startSession(courseId, examId, 20, "daily");
      if (s.note) sessionStorage.setItem(`note-${s.sessionId}`, s.note);
      go(`/session/${s.sessionId}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (!p) return <div className="page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;
  const pending = p.units.filter((u) => u.status !== "complete" || u.concepts === 0);

  return (
    <div className="page progress-page">
      <a className="linkish small" href="#/">
        ← {p.courseName}
      </a>
      <h1 className="course-name">
        {p.examName} <span className="muted exam-when">· {new Date(p.date + "T00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })}, {p.result ? "complete" : p.daysLeft >= 0 ? `${p.daysLeft} days left` : "past"}</span>
      </h1>

      {p.result ? (
        <div className="banner">
          <strong>Complete</strong>
          {p.result.grade != null ? ` · grade ${pctText(p.result.grade)}` : " · grade pending"}
          {p.goal != null && ` · goal ${pctText(p.goal)}`}
          {p.result.questions != null && p.result.unsure != null && ` · unsure of ${p.result.unsure} of ${p.result.questions} questions`}
          {p.result.grade == null && p.result.confidence.prediction && ` · about ${pctText(p.result.confidence.prediction.grade)} predicted from how sure you were`}. This page shows where things stand now; what TestEd showed going in is in{" "}
          <a href="#/history">History and Statistics</a>.
        </div>
      ) : (
        p.estimate && (
          <section className="card estimate-card">
            <EstimateLine estimate={p.estimate} goal={p.goal} pace />
          </section>
        )
      )}

      <section className="card stat-grid">
        <div className="stat">
          <span className="stat-num">{pctText(p.examRecall)}</span>
          <span className="stat-label">predicted exam-day recall</span>
        </div>
        <div className="stat">
          <span className="stat-num">{p.dueNow}</span>
          <span className="stat-label">due today</span>
        </div>
        <div className="stat">
          <span className="stat-num">{p.dueWeek}</span>
          <span className="stat-label">due this week</span>
        </div>
        <div className="stat">
          <span className="stat-num">{p.unseen}</span>
          <span className="stat-label">not seen yet</span>
        </div>
        <div className="stat" title="Time spent in sessions and mock exams for this exam (including reading feedback and the breaks after them; gaps over 5 minutes count as 5, paused time not at all), plus study time you logged.">
          <span className="stat-num">{durationText(p.studyMs)}</span>
          <span className="stat-label">studied</span>
        </div>
      </section>
      <p className="muted small">
        Exam-day recall is the predicted share of the {p.concepts} concepts you'd remember on exam day if you stopped studying now; concepts you haven't seen count as 0. The goal line is {Math.round(TARGET * 100)}%.
        {!p.complete && pending.length > 0 && ` Based on seeded content only: ${pending.map((u) => u.id).join(", ")} still to come.`}
      </p>

      <StudyByDay hours={p.studyByHour} examDate={p.date} />
      {!p.result && <StudyLog
        courseId={courseId}
        examId={examId}
        entries={p.studyLog}
        onChange={() => api.progress(courseId, examId).then(setP).catch((e) => setError(e.message))}
      />}

      <MockHistory mocks={p.mocks} goal={p.goal} />

      <section className="section">
        <h2 className="label">By lecture</h2>
        <table className="progress-table">
          <thead>
            <tr>
              <th>Lecture</th>
              <th className="num">Seen</th>
              <th className="num">Recall now</th>
              <th className="num">On exam day</th>
            </tr>
          </thead>
          <tbody>
            {p.units.map((u) => (
              <tr key={u.id} className={u.concepts === 0 ? "muted" : ""}>
                <td>
                  {u.label}
                  {u.dueNow > 0 && <span className="tag tag-retest">{u.dueNow} due</span>}
                </td>
                <td className="num">{u.concepts ? `${u.seen}/${u.concepts}` : u.status}</td>
                <td className="num" title="Recall now, for the concepts you've seen">{u.concepts ? pctText(u.recallNow) : null}</td>
                <td className="num" title="Predicted recall on exam day, counting unseen concepts as 0">{u.concepts ? pctText(u.examRecall) : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {p.weakest.length > 0 && (
        <section className="section">
          <h2 className="label">Weakest concepts</h2>
          <p className="muted small">Ranked by predicted recall on exam day. Misses you were sure about come first.</p>
          <ul className="concept-list">
            {p.weakest.map((c) => (
              <li key={c.conceptId}>
                <div>
                  <strong>{c.name}</strong>
                  <div className="muted small">{p.units.find((u) => u.id === c.unitId)?.label}</div>
                </div>
                <div className="tags">
                  {c.boost && <span className="tag tag-alert">missed while sure</span>}
                  {c.due && <span className="tag tag-retest">due</span>}
                  <span className="tag tag-neutral" title="Predicted recall on exam day">{pctText(c.recallAtExam)} on exam day</span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Coverage units={p.coverage} />

      {p.memorised.length > 0 && (
        <section className="section">
          <h2 className="label">Needs new versions</h2>
          <p className="muted small">
            You've seen every version of these questions 3+ times, so you may be recognising the question rather than recalling the idea. Ask Claude
            to top them up with new versions.
          </p>
          <ul className="concept-list compact">
            {p.memorised.map((c) => (
              <li key={c.conceptId}>{c.name}</li>
            ))}
          </ul>
        </section>
      )}

      {error && <p className="error">{error}</p>}
      {!p.result && (
        <button className="primary big" onClick={startDaily} disabled={busy}>
          Start daily review · 20 questions
        </button>
      )}
    </div>
  );
}

type UnitCov = Progress["coverage"][number];
const NOUN = { slides: ["slide", "slides"], pages: ["page", "pages"], sections: ["section", "sections"], none: ["part", "parts"] } as const;

/** Which slides / pages / sections have questions citing them: a quick way to audit the question bank. */
function Coverage({ units }: { units: UnitCov[] }) {
  const shown = units.filter((u) => u.mode !== "none");
  if (!shown.length) return null;
  return (
    <section className="section">
      <h2 className="label">Coverage</h2>
      <p className="muted small">
        Each square is a slide or page of the source; the stronger the colour, the more questions cite it. Red outlines have no questions: skim those
        slides yourself, or flag them for Claude to cover. Hatched squares were left out on purpose (title slides, videos, references).
      </p>
      {shown.map((u) => (
        <CoverageUnit key={u.unitId} u={u} />
      ))}
    </section>
  );
}

function CoverageUnit({ u }: { u: UnitCov }) {
  const [one, many] = NOUN[u.mode];
  const total = u.parts.length;
  const level = (n: number) => (n === 0 ? 0 : n <= 2 ? 1 : n <= 5 ? 2 : 3);
  const tip = (p: UnitCov["parts"][number]) =>
    `${u.mode === "sections" ? p.label : `${one[0].toUpperCase()}${one.slice(1)} ${p.label}`}: ` +
    (p.skipped ? `left out (${p.skipped})` : p.mcq + p.recall ? `${p.mcq} multiple choice, ${p.recall} typed` : "no questions");
  return (
    <div className="card cov-unit">
      <div className="cov-head">
        <strong>
          {u.unitId} · {u.title}
        </strong>
        {!u.tested && <span className="tag tag-supporting">supporting</span>}
        <span className="muted small cov-count">
          {u.covered}/{total} {total === 1 ? one : many} with questions
        </span>
      </div>
      {u.mode === "sections" ? (
        <ul className="cov-sections">
          {u.parts.map((p) => (
            <li key={p.label} className={p.skipped ? "skipped" : p.mcq + p.recall ? "" : "gap"} title={tip(p)}>
              <span>{p.label}</span>
              <span className="muted small">{p.skipped ? "left out" : p.mcq + p.recall || "none"}</span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="cov-grid" role="list">
          {u.parts.map((p) => (
            <span key={p.label} role="listitem" className={`cov-cell l${level(p.mcq + p.recall)} ${p.skipped ? "skipped" : ""}`} title={tip(p)}>
              {p.label}
            </span>
          ))}
        </div>
      )}
      {u.uncovered.length > 0 && u.mode !== "sections" && (
        <p className="small cov-gaps">
          No questions: {many} {u.uncovered.join(", ")}
        </p>
      )}
      {u.subsections.length > 0 && (
        <p className="muted small">
          Sections cited: {u.subsections.map((s) => `${s.label} (${s.mcq + s.recall})`).join(" · ")}
        </p>
      )}
    </div>
  );
}

type Mock = Progress["mocks"][number];

const dateText = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** Every handed-in mock exam: a score line over time (from two mocks on) and a table with the details. */
function MockHistory({ mocks, goal }: { mocks: Mock[]; goal: number | null }) {
  if (!mocks.length)
    return (
      <section className="section">
        <h2 className="label">Mock exams</h2>
        <p className="muted small">No mock exams handed in yet. Start one from the home screen; your scores will build up here.</p>
      </section>
    );
  return (
    <section className="section">
      <h2 className="label">Mock exams</h2>
      {mocks.length >= 2 && <ScoreChart mocks={mocks} goal={goal} />}
      <table className="progress-table mock-table">
        <thead>
          <tr>
            <th>Date</th>
            <th className="num">Score</th>
            <th className="num">Change</th>
            <th className="num">Questions</th>
            <th className="num">Time taken</th>
            <th className="num hide-narrow">Not sure</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {mocks
            .map((m, i) => ({ m, prev: mocks[i - 1] }))
            .reverse()
            .map(({ m, prev }) => {
              const change = prev ? Math.round(m.pct * 100) - Math.round(prev.pct * 100) : null;
              return (
                <tr key={m.sessionId}>
                  <td>{dateText(m.endedAt)}</td>
                  <td className="num">
                    <strong>{pctText(m.pct)}</strong> <span className="muted small">{m.correct}/{m.total}</span>
                  </td>
                  <td className={`num ${change == null ? "muted" : change > 0 ? "up" : change < 0 ? "down" : "muted"}`}>
                    {change == null ? "—" : change > 0 ? `▲ ${change}` : change < 0 ? `▼ ${-change}` : "±0"}
                  </td>
                  <td className="num">{m.total}</td>
                  <td className="num" title={`${(m.durationMs / m.total / 1000).toFixed(0)} s per question`}>
                    {durationText(m.durationMs)}
                  </td>
                  <td className="num hide-narrow">
                    {m.unsure}
                    {m.total > 0 && <span className="muted"> ({(Math.round((m.unsure / m.total) * 1000) / 10).toString()}%)</span>}
                  </td>
                  <td className="num">
                    <a className="linkish small" href={`#/mock/${m.sessionId}`}>
                      Review
                    </a>
                  </td>
                </tr>
              );
            })}
        </tbody>
      </table>
      <p className="muted small">Change is in percentage points from the mock before. Time taken runs from starting the paper to handing it in.</p>
    </section>
  );
}

/** Score (%) per mock, in the order taken, on a fixed 0–100% scale, with your goal as a dashed line. */
function ScoreChart({ mocks, goal }: { mocks: Mock[]; goal: number | null }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 640, H = 170, L = 36, R = 16, T = 14, B = 26;
  const x = (i: number) => L + (mocks.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (mocks.length - 1));
  const y = (v: number) => T + (1 - v) * (H - T - B);
  const path = mocks.map((m, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(m.pct).toFixed(1)}`).join(" ");
  const h = hover != null ? mocks[hover] : null;
  return (
    <div className="score-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Mock exam scores: ${mocks.map((m) => `${dateText(m.endedAt)} ${pctText(m.pct)}`).join(", ")}`}>
        {[0, 0.5, 1].map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className="sc-grid" />
            <text x={L - 8} y={y(v) + 4} className="sc-axis" textAnchor="end">
              {v * 100}%
            </text>
          </g>
        ))}
        {goal != null && (
          <g>
            <line x1={L} x2={W - R} y1={y(goal)} y2={y(goal)} className="sc-goal" />
            <text x={W - R} y={y(goal) - 5} className="sc-axis" textAnchor="end">
              goal {pctText(goal)}
            </text>
          </g>
        )}
        <path d={path} className="sc-line" />
        {mocks.map((m, i) => (
          <g key={m.sessionId}>
            <circle cx={x(i)} cy={y(m.pct)} r={hover === i ? 6 : 4.5} className="sc-dot" />
            <text x={x(i)} y={H - 8} className="sc-axis" textAnchor="middle">
              {dateText(m.endedAt)}
            </text>
            {/* A bigger, invisible hit target than the dot. */}
            <circle cx={x(i)} cy={y(m.pct)} r={16} className="sc-hit" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />
          </g>
        ))}
        {/* The latest score, labelled directly. */}
        <text x={x(mocks.length - 1)} y={y(mocks[mocks.length - 1].pct) - 11} className="sc-label" textAnchor="middle">
          {pctText(mocks[mocks.length - 1].pct)}
        </text>
      </svg>
      {h && hover != null && (
        <div className="sc-tip" style={{ left: `${(x(hover) / W) * 100}%`, top: `${(y(h.pct) / H) * 100}%` }}>
          <strong>{pctText(h.pct)}</strong> · {h.correct}/{h.total}
          <div className="muted">
            {dateText(h.endedAt)} · {durationText(h.durationMs)}
          </div>
        </div>
      )}
    </div>
  );
}

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** 90 → "1h 30m", 45 → "45m", 0 → "—". */
const minutesText = (m: number) => (m < 0.5 ? "—" : m < 60 ? `${Math.round(m)}m` : `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, "0")}m`);

/**
 * Minutes studied per day (in your time zone) for this exam, as stacked bars: time in TestEd
 * (sessions, mock exams and the breaks after them) and time you logged by hand. From your first study
 * day, or the last 21 days if that's longer ago, up to today. Hover a bar for the exact time.
 */
function StudyByDay({ hours, examDate }: { hours: Progress["studyByHour"]; examDate: string }) {
  const [hover, setHover] = useState<number | null>(null);
  if (!hours.length) return null;
  const perDay = new Map<string, { app: number; logged: number }>();
  for (const h of hours) {
    const k = dayKey(new Date(`${h.hour}:00:00Z`));
    const cur = perDay.get(k) ?? { app: 0, logged: 0 };
    cur.app += h.ms / 60_000;
    cur.logged += h.loggedMs / 60_000;
    perDay.set(k, cur);
  }
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const first = new Date(`${[...perDay.keys()].sort()[0]}T12:00:00`);
  const span = Math.max(7, Math.min(21, Math.round((today.getTime() - first.getTime()) / 86_400_000) + 1));
  const days = Array.from({ length: span }, (_, i) => {
    const d = new Date(today);
    d.setDate(today.getDate() - (span - 1 - i));
    const v = perDay.get(dayKey(d)) ?? { app: 0, logged: 0 };
    return { date: d, key: dayKey(d), app: v.app, logged: v.logged, min: v.app + v.logged };
  });
  const max = Math.max(...days.map((d) => d.min), 1);
  // A round gridline value at or above the busiest day: 15, 30, 60, 90, 120… minutes.
  const top = [15, 30, 60, 90, 120, 180, 240, 300, 360, 480, 600].find((v) => v >= max) ?? Math.ceil(max / 60) * 60;
  const studied = days.filter((d) => d.min >= 0.5);
  const avg = studied.length ? studied.reduce((a, d) => a + d.min, 0) / studied.length : 0;
  const anyLogged = days.some((d) => d.logged >= 0.5);
  const label = (d: Date) => d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const split = (d: (typeof days)[number]) => (d.logged >= 0.5 ? ` (${minutesText(d.app)} in TestEd, ${minutesText(d.logged)} logged)` : "");
  const shown = hover != null ? days[hover] : null;

  return (
    <section className="section">
      <h2 className="label">Study time per day</h2>
      <div className="study-chart card">
        <div className="study-chart-head small">
          {shown ? (
            <span>
              <strong>{minutesText(shown.min)}</strong> <span className="muted">on {label(shown.date)}{split(shown)}</span>
            </span>
          ) : (
            <span>
              <strong>{minutesText(days.at(-1)!.min)}</strong> <span className="muted">today</span>
              {studied.length > 0 && (
                <>
                  {" "}
                  · <strong>{minutesText(avg)}</strong> <span className="muted">a day on days you studied</span>
                </>
              )}
            </span>
          )}
          {anyLogged && (
            <span className="study-legend">
              <span className="key app" /> In TestEd <span className="key logged" /> Logged
            </span>
          )}
        </div>
        <div className="study-plot" role="img" aria-label={`Minutes studied per day over the last ${span} days. ${days.map((d) => `${label(d.date)}: ${minutesText(d.min)}${split(d)}`).join("; ")}`}>
          <div className="study-grid" aria-hidden>
            <span className="study-grid-label">{minutesText(top)}</span>
          </div>
          <div className="study-bars" onMouseLeave={() => setHover(null)}>
            {days.map((d, i) => (
              <div
                key={d.key}
                className={`study-col ${hover === i ? "on" : ""} ${d.key === examDate ? "exam" : ""}`}
                onMouseEnter={() => setHover(i)}
                onClick={() => setHover(hover === i ? null : i)}
                title={`${label(d.date)}: ${minutesText(d.min)}${split(d)}`}
              >
                <div className="study-stack" style={{ height: `${(d.min / top) * 100}%` }}>
                  {d.logged >= 0.5 && <div className="study-bar logged" style={{ flexGrow: d.logged }} />}
                  {d.app >= 0.5 && <div className="study-bar app" style={{ flexGrow: d.app }} />}
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="study-axis" aria-hidden>
          {days.map((d, i) => (
            <span key={d.key} className={hover === i ? "on" : ""}>
              {span <= 14 || i % 3 === (span - 1) % 3 ? d.date.getDate() : ""}
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}

/** Log study time spent outside TestEd (slides, textbook, notes), and see or remove what you've logged. */
function StudyLog({
  courseId,
  examId,
  entries,
  onChange,
}: {
  courseId: string;
  examId: string;
  entries: Progress["studyLog"];
  onChange: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [hours, setHours] = useState("");
  const [mins, setMins] = useState("");
  const [day, setDay] = useState(() => dayKey(new Date()));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const total = (Number(hours) || 0) * 60 + (Number(mins) || 0);
  const ok = total >= 1 && total <= 16 * 60 && /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= dayKey(new Date());

  const save = async () => {
    if (!ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Midday local time on the chosen day, so it lands on that day in your time zone.
      await api.logStudy({ courseId, examId, at: new Date(`${day}T12:00:00`).toISOString(), minutes: total, note: note.trim() || undefined });
      setHours("");
      setMins("");
      setNote("");
      setOpen(false);
      onChange();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: number) => {
    if (!confirm("Remove this logged study time?")) return;
    try {
      await api.deleteStudyLog(id);
      onChange();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const list = showAll ? entries : entries.slice(0, 5);

  return (
    <section className="section study-log">
      <div className="study-log-head">
        <h2 className="label">Study outside TestEd</h2>
        {!open && (
          <button className="linkish small" onClick={() => setOpen(true)}>
            + Log study time
          </button>
        )}
      </div>
      {open && (
        <div className="card study-log-form">
          <div className="study-log-fields">
            <label className="small">
              Time
              <span className="study-log-dur">
                <input className="chip-input" inputMode="numeric" placeholder="0" value={hours} autoFocus onChange={(e) => setHours(e.target.value.replace(/\D/g, "").slice(0, 2))} aria-label="Hours" />
                h
                <input className="chip-input" inputMode="numeric" placeholder="45" value={mins} onChange={(e) => setMins(e.target.value.replace(/\D/g, "").slice(0, 3))} onKeyDown={(e) => e.key === "Enter" && save()} aria-label="Minutes" />
                m
              </span>
            </label>
            <label className="small">
              Day
              <input className="chip-input study-log-day" type="date" value={day} max={dayKey(new Date())} onChange={(e) => setDay(e.target.value)} />
            </label>
            <label className="small study-log-note">
              What (optional)
              <input className="chip-input" placeholder="Re-read chapter 14, reviewed L16 slides…" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} />
            </label>
          </div>
          <div className="study-log-actions">
            <button className="primary" disabled={!ok || busy} onClick={save}>
              Log {total >= 1 ? minutesText(total) : "time"}
            </button>
            <button className="linkish small" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
      {entries.length > 0 ? (
        <ul className="study-log-list">
          {list.map((e) => (
            <li key={e.id}>
              <span className="study-log-when">{new Date(e.at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}</span>
              <strong>{minutesText(e.minutes)}</strong>
              <span className="muted study-log-what">{e.note ?? ""}</span>
              <button className="linkish small" onClick={() => remove(e.id)} aria-label="Remove this entry">
                Remove
              </button>
            </li>
          ))}
          {entries.length > 5 && (
            <li className="study-log-more">
              <button className="linkish small" onClick={() => setShowAll((v) => !v)}>
                {showAll ? "Show fewer" : `Show all ${entries.length}`}
              </button>
            </li>
          )}
        </ul>
      ) : (
        !open && <p className="muted small">Reviewing slides or re-reading the textbook? Log it here so it counts in your study time.</p>
      )}
    </section>
  );
}
