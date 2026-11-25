import { useEffect, useState } from "react";
import { api, type Progress } from "./api.ts";
import { go } from "./App.tsx";
import { pctText } from "./Home.tsx";

const TARGET = 0.9;

function Meter({ value, label }: { value: number | null; label: string }) {
  const v = value ?? 0;
  const tone = value == null ? "none" : v >= TARGET ? "good" : v >= 0.7 ? "ok" : "low";
  return (
    <div className="meter" title={`${label}: ${pctText(value)}`}>
      <div className="meter-track">
        <div className={`meter-fill tone-${tone}`} style={{ width: `${Math.round(v * 100)}%` }} />
        <div className="meter-target" style={{ left: `${TARGET * 100}%` }} />
      </div>
      <span className="meter-num">{pctText(value)}</span>
    </div>
  );
}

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
        {p.examName} <span className="muted exam-when">· {new Date(p.date + "T00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })}, {p.daysLeft >= 0 ? `${p.daysLeft} days left` : "past"}</span>
      </h1>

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
      </section>
      <p className="muted small">
        Exam-day recall is the predicted share of the {p.concepts} concepts you'd remember on exam day if you stopped studying now; concepts you haven't seen count as 0. The goal line is {Math.round(TARGET * 100)}%.
        {!p.complete && pending.length > 0 && ` Based on seeded content only: ${pending.map((u) => u.id).join(", ")} still to come.`}
      </p>

      <section className="section">
        <h2 className="label">By lecture</h2>
        <table className="progress-table">
          <thead>
            <tr>
              <th>Lecture</th>
              <th className="num">Seen</th>
              <th>Recall now</th>
              <th>On exam day</th>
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
                <td>{u.concepts ? <Meter value={u.recallNow} label="Recall now (seen concepts)" /> : null}</td>
                <td>{u.concepts ? <Meter value={u.examRecall} label="Predicted on exam day" /> : null}</td>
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
      <button className="primary big" onClick={startDaily} disabled={busy}>
        Start daily review · 20 questions
      </button>
    </div>
  );
}
