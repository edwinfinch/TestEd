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

const countOk = (t: string) => t === "" || /^\d{1,4}$/.test(t);

/** "34 / 40 sure": the real exam's question count and how many you were unsure of. */
function CountFields({ questions, unsure, setQuestions, setUnsure }: { questions: string; unsure: string; setQuestions: (v: string) => void; setUnsure: (v: string) => void }) {
  const digits = (v: string) => v.replace(/\D/g, "").slice(0, 4);
  return (
    <span className="count-fields">
      <label className="small">
        Questions on the exam{" "}
        <input className={`chip-input ${questions ? "on" : ""}`} inputMode="numeric" value={questions} placeholder="40" onChange={(e) => setQuestions(digits(e.target.value))} />
      </label>
      <label className="small">
        Unsure of{" "}
        <input className={`chip-input ${unsure ? "on" : ""}`} inputMode="numeric" value={unsure} placeholder="0" onChange={(e) => setUnsure(digits(e.target.value))} />
      </label>
    </span>
  );
}

/** Client-side checks matching the server's, so mistakes show before saving. */
function countsProblem(questions: string, unsure: string): string | null {
  if (!countOk(questions) || !countOk(unsure)) return "Use whole numbers.";
  if (questions !== "" && Number(questions) < 1) return "An exam has at least 1 question.";
  if (unsure !== "" && questions === "") return "Enter how many questions the exam had too.";
  if (unsure !== "" && Number(unsure) > Number(questions)) return "You can't be unsure of more questions than the exam had.";
  return null;
}
const countValue = (t: string) => (t === "" ? null : Number(t));

/**
 * Marking an exam complete: how many questions it had and how many you were unsure of (both known on
 * the day), and the grade if it's out. Leave the grade empty and it stays pending.
 */
export function CompleteExam({
  courseId, exam, onDone, prompt,
}: { courseId: string; exam: { id: string; name: string; realExamSize?: number | null }; onDone: () => void; prompt?: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [questions, setQuestions] = useState(exam.realExamSize ? String(exam.realExamSize) : "");
  const [unsure, setUnsure] = useState("");
  const [grade, setGrade] = useState("");
  const problem = countsProblem(questions, unsure) ?? (grade !== "" && !gradeOk(grade) ? "A grade is a percentage from 0 to 100." : null);
  const complete = async () => {
    if (problem) return;
    try {
      await api.completeExam({ courseId, examId: exam.id, grade: grade === "" ? null : Number(grade) / 100, questions: countValue(questions), unsure: countValue(unsure) });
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
    <div className="card complete-card" onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT" && complete()}>
      <h2>Mark {exam.name} complete</h2>
      <p className="muted small">
        It moves to History and Statistics and takes no more sessions or mock exams. Nothing is deleted, and its questions stay available to later exams
        that cover the same lectures. What TestEd showed going into it is saved for your Estimated effort.
      </p>
      <div className="complete-fields">
        <CountFields questions={questions} unsure={unsure} setQuestions={setQuestions} setUnsure={setUnsure} />
        <label className="small">
          Grade{" "}
          <input
            className={`chip-input ${grade && gradeOk(grade) ? "on" : ""}`}
            inputMode="decimal"
            value={grade}
            placeholder="—"
            onChange={(e) => setGrade(e.target.value.replace(/[^\d.]/g, "").slice(0, 5))}
            aria-label="Grade in percent"
          />{" "}
          %
        </label>
      </div>
      <p className="muted small">
        Questions you were unsure of: as best you remember. With your mock exams, they give a predicted grade while the real one is pending. Leave the
        grade empty if it isn't out yet; you can add it, or change any of these, later.
      </p>
      <div className="complete-actions">
        <button className="chip small on" disabled={!!problem} onClick={complete}>
          {grade === "" ? "Mark complete, grade pending" : "Mark complete"}
        </button>
        <button className="linkish small" onClick={() => setOpen(false)}>
          Cancel
        </button>
        {problem && (questions !== "" || unsure !== "" || grade !== "") && <span className="error small">{problem}</span>}
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

type Confidence = {
  unsureRate: number | null;
  mockUnsureRate: number | null;
  prediction: { grade: number; sureAccuracy: number | null; unsureAccuracy: number | null } | null;
};

/** "about 90% predicted from how sure you were (6 of 40 unsure)", or why there's no prediction. */
function ConfidenceNote({ questions, unsure, confidence }: { questions: number | null; unsure: number | null; confidence: Confidence }) {
  if (questions == null || unsure == null) return null;
  const p = confidence.prediction;
  const acc = (x: number | null) => (x == null ? "—" : pctText(x));
  if (!p) return <span className="muted">{unsure} of {questions} unsure (no mock answers to predict a grade from)</span>;
  return (
    <span
      title={`Your mock exams before the exam: right ${acc(p.sureAccuracy)} of the time when sure, ${acc(p.unsureAccuracy)} when unsure. Applied to ${questions - unsure} sure and ${unsure} unsure questions.`}
    >
      about <strong>{pctText(p.grade)}</strong> predicted from how sure you were <span className="muted">({unsure} of {questions} unsure)</span>
    </span>
  );
}

/** Edit the question counts of a completed exam. */
function CountsEditor({ courseId, examId, questions, unsure, onDone, onCancel }: { courseId: string; examId: string; questions: number | null; unsure: number | null; onDone: () => void; onCancel: () => void }) {
  const [q, setQ] = useState(questions == null ? "" : String(questions));
  const [u, setU] = useState(unsure == null ? "" : String(unsure));
  const [error, setError] = useState<string | null>(null);
  const problem = countsProblem(q, u);
  const save = async () => {
    if (problem) return;
    try {
      await api.updateResult({ courseId, examId, questions: countValue(q), unsure: countValue(u) });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <span className="counts-editor" onKeyDown={(e) => (e.key === "Enter" ? save() : e.key === "Escape" && onCancel())}>
      <CountFields questions={q} unsure={u} setQuestions={setQ} setUnsure={setU} />
      <button className="chip small" disabled={!!problem} onClick={save}>
        Save
      </button>
      <button className="linkish small" onClick={onCancel}>
        Cancel
      </button>
      {(problem || error) && <span className="error small">{error ?? problem}</span>}
    </span>
  );
}

type ResultInfo = { grade: number | null; questions: number | null; unsure: number | null; confidence: Confidence };

/** "Test 3: grade pending · about 90% predicted from how sure you were · Enter grade", for completed exams whose grade isn't out yet. */
export function PendingGrade({ courseId, exam, onDone }: { courseId: string; exam: { id: string; name: string; result: ResultInfo | null }; onDone: () => void }) {
  const [editing, setEditing] = useState<"grade" | "counts" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const r = exam.result;
  return (
    <div className="banner pending-grade small">
      <strong>{exam.name}:</strong> grade pending
      {r && r.questions != null && editing !== "counts" && (
        <>
          {" · "}
          <ConfidenceNote questions={r.questions} unsure={r.unsure} confidence={r.confidence} />
        </>
      )}
      {editing === "grade" ? (
        <GradeInput
          onCancel={() => setEditing(null)}
          onSave={async (grade) => {
            try {
              await api.updateResult({ courseId, examId: exam.id, grade });
              setEditing(null);
              onDone();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        />
      ) : editing === "counts" ? (
        <CountsEditor
          courseId={courseId}
          examId={exam.id}
          questions={r?.questions ?? null}
          unsure={r?.unsure ?? null}
          onCancel={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            onDone();
          }}
        />
      ) : (
        <span className="pending-actions">
          <button className="linkish small" onClick={() => setEditing("grade")}>
            Enter grade
          </button>
          <button className="linkish small" onClick={() => setEditing("counts")}>
            {r?.questions != null ? "Edit question counts" : "Add question counts"}
          </button>
        </span>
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
                    <th className="num" title="Questions you were unsure of on the real exam, and the share you marked unsure on its mock exams">Unsure</th>
                    <th className="num">Hours</th>
                    <th className="num" title="Count this exam in your Estimated effort">Include</th>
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
              Recall, last mock and last 5 are what TestEd showed going in: at the end of the exam date, or when you marked it complete if that was earlier. Hours include breaks and logged time. Untick “Include” for an exam you mostly prepared for outside TestEd, so it doesn't skew your estimates.
            </p>
          </section>

          <MockAccuracy h={h} />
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
  const [editingCounts, setEditingCounts] = useState(false);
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
        {e.confidence.prediction && (
          <div className="muted small" title="Predicted from how many questions you were unsure of, at your mock accuracy when sure and when unsure">
            ≈{pctText(e.confidence.prediction.grade)} from confidence
          </div>
        )}
      </td>
      <td className="num">{pctText(e.predicted.recall)}</td>
      <td className="num">{pctText(e.predicted.mock)}</td>
      <td className="num">{pctText(e.predicted.recent)}</td>
      <td className="num">
        {editingCounts ? (
          <CountsEditor
            courseId={e.courseId}
            examId={e.examId}
            questions={e.questions}
            unsure={e.unsure}
            onCancel={() => setEditingCounts(false)}
            onDone={() => {
              setEditingCounts(false);
              onChange();
            }}
          />
        ) : e.questions == null || e.unsure == null ? (
          <button className="linkish small" onClick={() => setEditingCounts(true)}>
            Add
          </button>
        ) : (
          <button className="linkish grade-value" title="Change question counts" onClick={() => setEditingCounts(true)}>
            {e.unsure}/{e.questions}
          </button>
        )}
        {!editingCounts && (
          <div className="muted small">
            {e.confidence.unsureRate != null && `${pctText(e.confidence.unsureRate)} · `}
            {e.confidence.mockUnsureRate != null ? `mocks ${pctText(e.confidence.mockUnsureRate)}` : "no mocks"}
          </div>
        )}
      </td>
      <td className="num" title={`${hoursText(e.hours.app)} in TestEd, ${hoursText(e.hours.breaks)} breaks, ${hoursText(e.hours.logged)} logged`}>
        {hoursText(e.totalHours)}
        {e.hoursPerConcept != null && (
          <div className="muted small" title="Study time per concept, counting time already spent on concepts carried over from earlier exams">
            {Math.round(e.hoursPerConcept * 60)} min/concept
          </div>
        )}
      </td>
      <td className="num">
        <input type="checkbox" checked={e.include} onChange={(ev) => save({ include: ev.target.checked })} aria-label={`Count ${e.examName} in estimates`} />
      </td>
    </tr>
  );
}

/** How well your mock accuracy carried over to real exams, from the question counts you entered. */
function MockAccuracy({ h }: { h: History }) {
  const rows = h.mockAccuracy;
  return (
    <section className="section">
      <h2 className="label">Mock accuracy</h2>
      {!rows.length ? (
        <p className="muted small">
          For each graded exam where you entered how many questions it had and how many you were unsure of, this compares the grade your mock accuracy
          predicted with the grade you got.
        </p>
      ) : (
        <>
          <table className="progress-table">
            <thead>
              <tr>
                <th>Exam</th>
                <th className="num" title="Share of questions you were unsure of: real exam vs its mock exams">Unsure: exam vs mocks</th>
                <th className="num" title="Sure questions at your mock accuracy when sure, unsure ones at your mock accuracy when unsure">Predicted</th>
                <th className="num">Grade</th>
                <th className="num">Gap</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.courseId}/${r.examId}`}>
                  <td>
                    {r.examName} <span className="muted small">{r.courseName}</span>
                  </td>
                  <td className="num">
                    {pctText(r.unsureRate)} vs {pctText(r.mockUnsureRate)}
                  </td>
                  <td className="num">{pctText(r.predicted)}</td>
                  <td className="num">{pctText(r.grade)}</td>
                  <td className={`num ${r.grade - r.predicted >= 0 ? "up" : "down"}`}>{signedPts(r.grade - r.predicted)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">
            Unsure on more of the real exam than on mocks: the exam asked things your mocks didn't, so mocks feel easier than the real thing. A gap with a
            similar unsure rate: your sure answers were less reliable on the real exam than on mocks. This is shown alongside your estimate and isn't
            used in it; the estimate only learns from real grades.
          </p>
        </>
      )}
    </section>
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
