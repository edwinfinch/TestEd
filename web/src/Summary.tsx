import { useEffect, useState } from "react";
import { api, type Summary } from "./api.ts";
import { go } from "./App.tsx";
import { BreakGate, breakOffered, clearBreakOffer } from "./Break.tsx";

const pct = (x: number | null) => (x == null ? "—" : `${Math.round(x * 100)}%`);

function duration(ms: number) {
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return m ? `${m} min ${s.toString().padStart(2, "0")} s` : `${s} s`;
}

export function SummaryView({ sessionId }: { sessionId: number }) {
  const [s, setS] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exported, setExported] = useState<string | null>(null);
  const [resting, setResting] = useState(() => breakOffered(sessionId));

  async function exportTyped() {
    try {
      const r = await api.exportTyped(sessionId);
      let copied = false;
      try {
        await navigator.clipboard.writeText(r.markdown);
        copied = true;
      } catch {
        /* clipboard can be unavailable; the file is still saved */
      }
      setExported(`${copied ? "Copied to the clipboard and saved" : "Saved"} to ${r.file ?? "exports/"}. Paste it into the Claude app for a review.`);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    api
      .summary(sessionId)
      .then((r) => {
        if (!r.answered) clearBreakOffer(sessionId); // nothing studied, nothing to rest after
        setS(r);
      })
      .catch((e) => setError(e.message));
  }, [sessionId]);

  // Cmd-Z (Ctrl-Z) from the results goes back to the last answered question, e.g. after an accidental Enter.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (breakOffered(sessionId)) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !(e.target as HTMLElement).closest("input, textarea")) {
        e.preventDefault();
        go(`/session/${sessionId}/review`);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sessionId]);

  async function again() {
    if (!s) return;
    setBusy(true);
    try {
      const r = await api.startSession(s.courseId, s.examId, s.requestedSize ?? (s.planned || 20), s.kind, s.units ?? undefined, s.minutes ?? undefined);
      if (r.note) sessionStorage.setItem(`note-${r.sessionId}`, r.note);
      go(`/session/${r.sessionId}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (resting && s?.answered)
    return (
      <BreakGate
        sessionId={sessionId}
        what="session"
        onDone={() => {
          clearBreakOffer(sessionId);
          setResting(false);
        }}
      />
    );
  if (!s) return <div className="page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;
  if (!s.answered)
    return (
      <div className="page">
        <div className="card">
          <h2>No answers in this session</h2>
          <button className="primary" onClick={() => go("/")}>Home</button>
        </div>
      </div>
    );

  const delta = s.firstTry.pct != null && s.previousPct != null ? Math.round((s.firstTry.pct - s.previousPct) * 100) : null;

  return (
    <div className="page summary">
      <section className="card score-card">
        <div className="score">
          <span className="score-big">
            {s.firstTry.correct}/{s.firstTry.total}
          </span>
          <span className="score-pct">{pct(s.firstTry.pct)} on the first try</span>
        </div>
        <div className="score-meta">
          {delta != null && (
            <span className={delta >= 0 ? "up" : "down"}>
              {delta >= 0 ? "▲" : "▼"} {Math.abs(delta)} pts vs last session
            </span>
          )}
          {s.retests.total > 0 && (
            <span>
              Second looks: {s.retests.correct}/{s.retests.total}
            </span>
          )}
          {s.sureAccuracy.total > 0 && (
            <span>
              When sure: {s.sureAccuracy.correct}/{s.sureAccuracy.total} right
            </span>
          )}
          <span>{duration(s.durationMs)}</span>
        </div>
        {!s.finished && <p className="muted small">Ended early: {s.answered} answers saved.</p>}
      </section>

      {s.typed.total > 0 && (
        <section className="card typed-card">
          <div>
            <h2>Typed answers</h2>
            <p className="muted small">
              {s.typed.gotIt} got it · {s.typed.partial} partly · {s.typed.missed} missed
            </p>
          </div>
          <button className="chip" onClick={exportTyped}>
            Export for Claude review
          </button>
          {exported && <p className="small exported">{exported}</p>}
        </section>
      )}

      {s.focus.length > 0 && (
        <section className="card focus">
          <h2>Focus next</h2>
          <ol>
            {s.focus.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ol>
        </section>
      )}

      {s.missed.length > 0 && (
        <section className="section">
          <h2 className="label">Missed concepts</h2>
          <ul className="concept-list">
            {s.missed.map((m) => (
              <li key={m.conceptId}>
                <div>
                  <strong>{m.name}</strong>
                  <div className="muted small">{m.unit}</div>
                </div>
                <div className="tags">
                  {m.confidentMiss && <span className="tag tag-alert">missed while sure</span>}
                  {m.recovered === true && <span className="tag tag-tested">right on second look</span>}
                  {m.recovered === false && <span className="tag tag-planned">still missed</span>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {s.shaky.length > 0 && (
        <section className="section">
          <h2 className="label">Right but unsure</h2>
          <p className="muted small">These come back sooner so the answer becomes something you know, not a lucky guess.</p>
          <ul className="concept-list compact">
            {s.shaky.map((m) => (
              <li key={m.conceptId}>
                <strong>{m.name}</strong> <span className="muted small">{m.unit}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {s.missed.length === 0 && s.shaky.length === 0 && <p className="muted">Nothing missed and nothing shaky. Nice work.</p>}

      {error && <p className="error">{error}</p>}
      <div className="summary-actions">
        <button className="primary" onClick={again} disabled={busy}>
          Another session ({s.minutes ? `${s.minutes} min` : (s.requestedSize ?? s.planned)})
        </button>
        <button className="chip" onClick={() => go("/")}>
          Home
        </button>
      </div>
    </div>
  );
}
