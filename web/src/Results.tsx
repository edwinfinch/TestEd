import { useEffect, useState, type ReactNode } from "react";
import { api, type Estimate, type History } from "./api.ts";
import { pctText } from "./Home.tsx";

// Completed exams (tests), grades, Estimated effort, and the History and Statistics page.

/** 0.4 → "25 min", 6.3 → "6.5 h", 14.2 → "14 h". */
export const hoursText = (h: number) =>
  h < 0.75 ? `${Math.max(5, Math.round((h * 60) / 5) * 5)} min` : h < 10 ? `${(Math.round(h * 2) / 2).toString()} h` : `${Math.round(h)} h`;

const BASED_ON = { recall: "exam-day recall", mock: "your last mock", recent: "your last-5-sessions average" } as const;
const PREDICTOR_NAME = { recall: "Exam-day recall", mock: "Last mock", recent: "Last 5 sessions" } as const;

function confidenceText(e: { confidence: string; graded: number }) {
  return `${e.confidence} confidence, ${e.graded} graded exam${e.graded === 1 ? "" : "s"}`;
}

/** One line: how much more study the goal needs. `pace` adds hours a day vs your recent days (progress page). */
export function EstimateLine({ estimate, goal, pace = false }: { estimate: Estimate | null; goal: number | null; pace?: boolean }) {
  if (!estimate || estimate.status === "no-concepts") return null;
  const why = "Learned from the exams you've completed: how your grades compared with what TestEd showed going in, and how your readiness grew with hours studied. See History and Statistics for the details.";
  let body: ReactNode;
  switch (estimate.status) {
    case "no-data":
      body = <span className="muted">Estimated effort appears after your first graded exam.</span>;
      break;
    case "no-goal":
      body = <span className="muted">Set a grade goal to see how much more study it needs.</span>;
      break;
    case "no-curve":
      body = <span className="muted">Not enough study history in your completed exams to estimate hours yet.</span>;
      break;
    case "on-track":
      body = (
        <span>
          <strong>On track:</strong> predicted about {pctText(estimate.predictedGrade)} against your {pctText(goal)} goal{" "}
          <span className="muted">· {confidenceText(estimate)}</span>
        </span>
      );
      break;
    case "ceiling":
      body = (
        <span>
          <strong>Unlikely to reach {pctText(goal)} with more hours alone.</strong>{" "}
          <span className="muted">
            Your past exams level off around {pctText(estimate.ceilingGrade)} · {confidenceText(estimate)}
          </span>
        </span>
      );
      break;
    case "hours": {
      const e = estimate as Extract<Estimate, { status: "hours" }> & { perDay?: number; days?: number; recentPerDay?: number };
      body = (
        <span>
          <strong>About {hoursText(e.hours)} more</strong> to reach {pctText(goal)}{" "}
          <span className="muted">
            (likely {hoursText(e.low)}–{hoursText(e.high)}) · predicted {pctText(e.predictedGrade)} now from {BASED_ON[e.basedOn]} · {confidenceText(e)}
          </span>
          {pace && e.perDay != null && e.days != null && (
            <span className="estimate-pace">
              ≈ {hoursText(e.perDay)} a day for {e.days === 1 ? "the last day" : `the next ${e.days} days`}
              {e.recentPerDay != null && <span className="muted">; you've averaged {e.recentPerDay < 1 / 60 ? "nothing" : hoursText(e.recentPerDay)} a day this week</span>}
            </span>
          )}
        </span>
      );
      break;
    }
  }
  return (
    <div className="estimate small" title={why}>
      <span className="estimate-label">Estimated effort</span> {body}
    </div>
  );
}

const gradeOk = (t: string) => /^\d{1,3}(\.\d)?$/.test(t) && Number(t) >= 0 && Number(t) <= 100;

/** A small "grade %" field with Save. */
export function GradeInput({ initial, onSave, onCancel, saveLabel = "Save grade" }: { initial?: number | null; onSave: (g: number) => void; onCancel?: () => void; saveLabel?: string }) {
  const [text, setText] = useState(initial != null ? String(Math.round(initial * 1000) / 10) : "");
  const ok = gradeOk(text);
  return (
    <span className="grade-input">
      <label className="small">
        Grade{" "}
        <input
          className={`chip-input ${ok ? "on" : ""}`}
          inputMode="decimal"
          autoFocus
          value={text}
          placeholder="85"
          onChange={(e) => setText(e.target.value.replace(/[^\d.]/g, "").slice(0, 5))}
          onKeyDown={(e) => {
            if (e.key === "Enter" && ok) onSave(Number(text) / 100);
            if (e.key === "Escape") onCancel?.();
          }}
          aria-label="Grade in percent"
        />{" "}
        %
      </label>
      <button className="chip small" disabled={!ok} onClick={() => onSave(Number(text) / 100)}>
        {saveLabel}
      </button>
      {onCancel && (
        <button className="linkish small" onClick={onCancel}>
          Cancel
        </button>
      )}
    </span>
  );
}

/** Marking an exam complete: enter the grade now, or leave it pending until it's released. */
export function CompleteExam({ courseId, exam, onDone, prompt }: { courseId: string; exam: { id: string; name: string }; onDone: () => void; prompt?: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const complete = async (grade: number | null) => {
    try {
      await api.completeExam(courseId, exam.id, grade);
      setOpen(false);
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!open)
    return prompt ? (
      <div className="banner complete-prompt">
        {prompt}{" "}
        <button className="chip small" onClick={() => setOpen(true)}>
          Mark it complete
        </button>
      </div>
    ) : (
      <button className="linkish" onClick={() => setOpen(true)}>
        Mark complete
      </button>
    );
  return (
    <div className="card complete-card">
      <h2>Mark {exam.name} complete</h2>
      <p className="muted small">
        It moves to History and Statistics and takes no more sessions or mock exams. Nothing is deleted, and its questions stay available to later exams
        that cover the same lectures. What TestEd showed going into it is saved for your Estimated effort.
      </p>
      <div className="complete-actions">
        <GradeInput onSave={(g) => complete(g)} saveLabel="Complete with this grade" />
        <button className="chip small" onClick={() => complete(null)}>
          Grade pending
        </button>
        <button className="linkish small" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

/** "Test 3: grade pending · Enter grade", for completed exams whose grade hasn't been released yet. */
export function PendingGrade({ courseId, exam, onDone }: { courseId: string; exam: { id: string; name: string }; onDone: () => void }) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="banner pending-grade small">
      <strong>{exam.name}:</strong> grade pending{" "}
      {editing ? (
        <GradeInput
          onCancel={() => setEditing(false)}
          onSave={async (grade) => {
            try {
              await api.updateResult({ courseId, examId: exam.id, grade });
              setEditing(false);
              onDone();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        />
      ) : (
        <button className="linkish small" onClick={() => setEditing(true)}>
          · Enter grade
        </button>
      )}
      {error && <span className="error"> {error}</span>}
    </div>
  );
}

// ---------- History and Statistics ----------

type HExam = History["exams"][number];

export function HistoryView() {
  const [h, setH] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api.history().then(setH).catch((e) => setError(e.message));
  useEffect(() => {
    load();
  }, []);
  if (!h) return <div className="page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;
  const t = h.totals;
  return (
    <div className="page history-page">
      <a className="linkish small" href="#/">
        ← Home
      </a>
      <h1 className="course-name">History and Statistics</h1>
      {!h.exams.length ? (
        <div className="card">
          <p className="muted">
            No completed exams yet. Once an exam is over, mark it complete from the home screen. It moves here with your grade, and TestEd starts learning
            how much study your goals take.
          </p>
        </div>
      ) : (
        <>
          <section className="card stat-grid">
            <div className="stat">
              <span className="stat-num">{t.exams}</span>
              <span className="stat-label">exams completed</span>
            </div>
            <div className="stat">
              <span className="stat-num">{hoursText(t.hours)}</span>
              <span className="stat-label">studied for them</span>
            </div>
            <div className="stat">
              <span className="stat-num">{pctText(t.averageGrade)}</span>
              <span className="stat-label">average grade</span>
            </div>
            {t.averageVsGoal != null && (
              <div className="stat">
                <span className={`stat-num ${t.averageVsGoal >= 0 ? "up" : "down"}`}>{signedPts(t.averageVsGoal)}</span>
                <span className="stat-label">vs your goals, on average</span>
              </div>
            )}
          </section>

          <section className="section">
            <h2 className="label">Completed exams</h2>
            <div className="history-table-wrap">
              <table className="progress-table history-table">
                <thead>
                  <tr>
                    <th>Exam</th>
                    <th className="num">Grade</th>
                    <th className="num" title="Predicted exam-day recall going in">Recall</th>
                    <th className="num">Last mock</th>
                    <th className="num">Last 5</th>
                    <th className="num">Hours</th>
                    <th className="num" title="Hours per concept, counting time already spent on concepts carried over from earlier exams">h / concept</th>
                    <th className="num" title="Count this exam in your Estimated effort">In estimates</th>
                  </tr>
                </thead>
                <tbody>
                  {h.exams.map((e) => (
                    <HistoryRow key={`${e.courseId}/${e.examId}`} e={e} onChange={load} />
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small">
              Recall, last mock and last 5 are what TestEd showed going in: at the end of the exam date, or when you marked it complete if that was earlier. Hours include breaks and logged time. Turn off “in
              estimates” for an exam you mostly prepared for outside TestEd, so it doesn't skew your estimates.
            </p>
          </section>

          <HowItWorks h={h} />
        </>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

const signedPts = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))} pts`;

function HistoryRow({ e, onChange }: { e: HExam; onChange: () => void }) {
  const [editing, setEditing] = useState(false);
  const save = async (body: { grade?: number | null; include?: boolean }) => {
    await api.updateResult({ courseId: e.courseId, examId: e.examId, ...body });
    setEditing(false);
    onChange();
  };
  const when = new Date(e.date + "T00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  return (
    <tr className={e.include ? "" : "excluded"}>
      <td>
        <a href={`#/progress/${encodeURIComponent(e.courseId)}/${encodeURIComponent(e.examId)}`}>{e.examName}</a>
        <div className="muted small">
          {e.courseName} · {when}
          {e.carriedConcepts > 0 && ` · ${e.carriedConcepts} of ${e.concepts} concepts carried over`}
        </div>
      </td>
      <td className="num">
        {editing ? (
          <GradeInput initial={e.grade} onSave={(grade) => save({ grade })} onCancel={() => setEditing(false)} saveLabel="Save" />
        ) : e.grade == null ? (
          <button className="linkish small" onClick={() => setEditing(true)}>
            Enter grade
          </button>
        ) : (
          <button className="linkish grade-value" title="Change grade" onClick={() => setEditing(true)}>
            {pctText(e.grade)}
          </button>
        )}
        {e.goal != null && <div className="muted small">goal {pctText(e.goal)}</div>}
      </td>
      <td className="num">{pctText(e.predicted.recall)}</td>
      <td className="num">{pctText(e.predicted.mock)}</td>
      <td className="num">{pctText(e.predicted.recent)}</td>
      <td className="num" title={`${hoursText(e.hours.app)} in TestEd, ${hoursText(e.hours.breaks)} breaks, ${hoursText(e.hours.logged)} logged`}>
        {hoursText(e.totalHours)}
      </td>
      <td className="num">{e.hoursPerConcept == null ? "—" : `${Math.round(e.hoursPerConcept * 60)} min`}</td>
      <td className="num">
        <input type="checkbox" checked={e.include} onChange={(ev) => save({ include: ev.target.checked })} aria-label={`Count ${e.examName} in estimates`} />
      </td>
    </tr>
  );
}

function HowItWorks({ h }: { h: History }) {
  const m = h.model;
  return (
    <section className="section">
      <h2 className="label">How your estimate works</h2>
      <div className="card how-card">
        <p className="small">
          <strong>1. How your grades compare with TestEd.</strong> For each graded exam, TestEd compares your real grade with what it showed going in.
          The average gap corrects future predictions, and how much the gap varies sets the likely range.{" "}
          {m.graded < 2 ? "With fewer than 2 graded exams it uses exam-day recall." : "It uses whichever measure has been closest to your real grades."}
        </p>
        <table className="progress-table calib-table">
          <thead>
            <tr>
              <th>Measure</th>
              <th className="num">Exams</th>
              <th className="num">Average gap</th>
              <th className="num">Typically off by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {m.calibration.map((c) => (
              <tr key={c.predictor} className={c.n ? "" : "muted"}>
                <td>{PREDICTOR_NAME[c.predictor]}</td>
                <td className="num">{c.n}</td>
                <td className="num" title="Your grade minus this measure">{c.offset == null ? "—" : signedPts(c.offset)}</td>
                <td className="num">{c.spread == null ? "—" : `±${Math.round(c.spread * 100)} pts`}</td>
                <td className="num">{c.predictor === m.predictor && m.graded > 0 && <span className="tag tag-tested">in use</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <p className="small">
          <strong>2. How your readiness grows with study.</strong> Each dot is one study day of a completed exam: hours per concept so far (counting time
          already spent on concepts carried over from earlier exams) against the exam-day recall TestEd showed that evening. The curve is fitted
          through them; the dashed line is where it levels off.
        </p>
        {m.curve ? (
          <CurveChart exams={h.exams} curve={m.curve} />
        ) : (
          <p className="muted small">Not enough study days yet to fit a curve: it needs at least 3, from exams counted in estimates.</p>
        )}
        <p className="small">
          <strong>3. The estimate.</strong> Your current readiness and your goal are both placed on the curve; the hours between them, times the
          number of concepts in the exam, is the estimate. Confidence is low with 1 graded exam, medium with 2, and good from 3. Once a course has 2
          graded exams, its own gaps start to count too.
        </p>
      </div>
    </section>
  );
}

function CurveChart({ exams, curve }: { exams: HExam[]; curve: NonNullable<History["model"]["curve"]> }) {
  const [hover, setHover] = useState<{ e: HExam; x: number; y: number } | null>(null);
  const pts = exams.flatMap((e) => e.curve.map((p) => ({ e, x: p.x, y: p.y })));
  const W = 640, H = 220, L = 40, R = 16, T = 14, B = 30;
  const maxX = Math.max(...pts.map((p) => p.x), curve.pace * 3) * 1.08;
  const sx = (x: number) => L + (x / maxX) * (W - L - R);
  const sy = (y: number) => T + (1 - y) * (H - T - B);
  const line = Array.from({ length: 61 }, (_, i) => {
    const x = (i / 60) * maxX;
    return `${i ? "L" : "M"}${sx(x).toFixed(1)},${sy(curve.ceiling * (1 - Math.exp(-x / curve.pace))).toFixed(1)}`;
  }).join(" ");
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * maxX);
  return (
    <div className="score-chart curve-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Learning curve: exam-day recall levels off around ${pctText(curve.ceiling)}; ${pts.length} study days plotted.`}>
        {[0, 0.5, 1].map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={sy(v)} y2={sy(v)} className="sc-grid" />
            <text x={L - 8} y={sy(v) + 4} className="sc-axis" textAnchor="end">
              {v * 100}%
            </text>
          </g>
        ))}
        {ticks.map((x, i) => (
          <text key={i} x={sx(x)} y={H - 10} className="sc-axis" textAnchor="middle">
            {Math.round(x * 60)} min
          </text>
        ))}
        <line x1={L} x2={W - R} y1={sy(curve.ceiling)} y2={sy(curve.ceiling)} className="sc-goal" />
        <text x={W - R} y={sy(curve.ceiling) - 5} className="sc-axis" textAnchor="end">
          levels off ≈ {pctText(curve.ceiling)}
        </text>
        {pts.map((p, i) => (
          <circle
            key={i}
            cx={sx(p.x)}
            cy={sy(p.y)}
            r={hover && hover.x === p.x && hover.y === p.y ? 6 : 4}
            className="curve-dot"
            onMouseEnter={() => setHover(p)}
            onMouseLeave={() => setHover(null)}
          />
        ))}
        <path d={line} className="sc-line" />
      </svg>
      <div className="curve-axis-label muted small">study time per concept</div>
      {hover && (
        <div className="sc-tip" style={{ left: `${(sx(hover.x) / W) * 100}%`, top: `${(sy(hover.y) / H) * 100}%` }}>
          <strong>{pctText(hover.y)}</strong> exam-day recall
          <div className="muted">
            {hover.e.examName} · {Math.round(hover.x * 60)} min per concept
          </div>
        </div>
      )}
    </div>
  );
}
