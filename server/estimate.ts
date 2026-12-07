// Estimated effort: how many more hours of study an exam needs to reach your grade goal, learned
// from the exams (tests) you've completed. Pure functions; server/results.ts feeds them data.
//
// Two links, estimated separately (PLAN.md §v0.7):
//  1. readiness → grade (calibration): how far your real grade landed from what TestEd showed going
//     in (exam-day recall, last mock, 5-session average). The average gap is an offset; its spread is
//     the uncertainty.
//  2. hours → readiness (learning curve): readiness = ceiling × (1 − e^(−hours per concept / pace)),
//     fitted to the day-by-day timelines of completed exams.

export type Predictor = "recall" | "mock" | "recent";
export const PREDICTORS: Predictor[] = ["recall", "mock", "recent"];

/** One graded, included exam, as calibration sees it. */
export interface GradedExam {
  courseId: string;
  grade: number;
  recall: number | null;
  mock: number | null;
  recent: number | null;
}

export interface Calibration {
  predictor: Predictor;
  n: number;
  offset: number; // mean (grade − predictor)
  spread: number; // how far off a prediction tends to be (SD of the gaps, with a floor)
  mae: number; // mean absolute gap
}

export interface CurvePoint {
  x: number; // hours per concept
  y: number; // predicted exam-day recall
  w: number; // weight: each exam counts equally, however many days it has
}

export interface Curve {
  ceiling: number;
  pace: number; // hours per concept to get ~63% of the way to the ceiling
  points: number;
}

const DEFAULT_SPREAD = 0.08; // with a single graded exam: ±8 points
const MIN_SPREAD = 0.03;

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Calibration of one predictor across graded exams (null when no exam has it). */
export function calibrate(graded: GradedExam[], predictor: Predictor): Calibration | null {
  const gaps = graded.filter((g) => g[predictor] != null).map((g) => g.grade - (g[predictor] as number));
  if (!gaps.length) return null;
  const offset = mean(gaps);
  const spread = gaps.length < 2 ? DEFAULT_SPREAD : Math.max(MIN_SPREAD, Math.sqrt(gaps.reduce((a, d) => a + (d - offset) ** 2, 0) / (gaps.length - 1)));
  return { predictor, n: gaps.length, offset, spread, mae: mean(gaps.map(Math.abs)) };
}

/**
 * The predictor to trust: exam-day recall until there are 2 graded exams; after that, whichever
 * has been closest to your real grade among those available for every graded exam.
 */
export function choosePredictor(graded: GradedExam[]): Predictor {
  if (graded.length < 2) return "recall";
  let best: Calibration | null = null;
  for (const p of PREDICTORS) {
    const c = calibrate(graded, p);
    if (!c || c.n < graded.length) continue;
    if (!best || c.mae < best.mae - 1e-9) best = c;
  }
  return best?.predictor ?? "recall";
}

/**
 * Calibration for one course: the shared one, pulled toward the course's own gaps once the course
 * has 2+ graded exams (weight n/(n+2), so one odd exam can't swing it far).
 */
export function courseCalibration(graded: GradedExam[], predictor: Predictor, courseId: string): Calibration | null {
  const shared = calibrate(graded, predictor);
  if (!shared) return null;
  const own = calibrate(
    graded.filter((g) => g.courseId === courseId),
    predictor,
  );
  if (!own || own.n < 2) return shared;
  const k = own.n / (own.n + 2);
  return { ...shared, offset: shared.offset + k * (own.offset - shared.offset) };
}

export const readinessAt = (c: Curve, x: number) => c.ceiling * (1 - Math.exp(-Math.max(0, x) / c.pace));

/** Hours per concept the curve needs to reach readiness r (null at or above the ceiling). */
export function hoursFor(c: Curve, r: number): number | null {
  if (r <= 0) return 0;
  if (r >= c.ceiling - 1e-3) return null;
  return -c.pace * Math.log(1 - r / c.ceiling);
}

/** Weighted least-squares fit of the learning curve, by grid search (robust with little data). */
export function fitCurve(points: CurvePoint[]): Curve | null {
  const pts = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.x > 0);
  if (pts.length < 3 || new Set(pts.map((p) => p.x.toFixed(4))).size < 2) return null;
  const sse = (ceiling: number, pace: number) => pts.reduce((a, p) => a + p.w * (p.y - ceiling * (1 - Math.exp(-p.x / pace))) ** 2, 0);
  let best = { ceiling: 1, pace: 1, e: Infinity };
  const paces = Array.from({ length: 160 }, (_, i) => 0.002 * Math.pow(10, (i / 159) * Math.log10(10 / 0.002)));
  for (let ceiling = 0.3; ceiling <= 1.0001; ceiling += 0.01)
    for (const pace of paces) {
      const e = sse(ceiling, pace);
      if (e < best.e) best = { ceiling, pace, e };
    }
  // Refine around the best cell.
  for (let ceiling = best.ceiling - 0.01; ceiling <= Math.min(1, best.ceiling + 0.01); ceiling += 0.001)
    for (let f = 0.9; f <= 1.1; f += 0.005) {
      const e = sse(ceiling, best.pace * f);
      if (e < best.e) best = { ceiling, pace: best.pace * f, e };
    }
  return { ceiling: Math.min(1, best.ceiling), pace: best.pace, points: pts.length };
}

export type Confidence = "low" | "medium" | "good";
export const confidenceFor = (graded: number): Confidence => (graded >= 3 ? "good" : graded === 2 ? "medium" : "low");

export type Estimate =
  | { status: "no-data" } // no graded exam yet
  | { status: "no-curve" } // graded, but not enough study history to fit the learning curve
  | { status: "no-goal" }
  | { status: "no-concepts" }
  | { status: "on-track"; predictedGrade: number; basedOn: Predictor; graded: number; confidence: Confidence }
  | { status: "ceiling"; predictedGrade: number; ceilingGrade: number; basedOn: Predictor; graded: number; confidence: Confidence }
  | {
      status: "hours";
      hours: number;
      low: number;
      high: number;
      predictedGrade: number;
      basedOn: Predictor;
      graded: number;
      confidence: Confidence;
    };

export interface EstimateInput {
  goal: number | null;
  now: Record<Predictor, number | null>; // current readiness by each predictor
  concepts: number;
  courseId: string;
}

export interface Model {
  graded: GradedExam[];
  predictor: Predictor;
  curve: Curve | null;
}

/**
 * Hours remaining to reach the goal. Your current readiness (by the trusted predictor, falling back
 * to recall when it isn't available yet) is turned into a predicted grade, then both it and the goal
 * are placed on the learning curve in recall terms; the gap × the number of concepts is the estimate.
 */
export function estimate(model: Model, input: EstimateInput): Estimate {
  const n = model.graded.length;
  if (!n) return { status: "no-data" };
  if (input.goal == null) return { status: "no-goal" };
  if (!input.concepts) return { status: "no-concepts" };
  const basedOn: Predictor = input.now[model.predictor] != null ? model.predictor : "recall";
  const cal = courseCalibration(model.graded, basedOn, input.courseId);
  const recallCal = courseCalibration(model.graded, "recall", input.courseId);
  const value = input.now[basedOn];
  if (!cal || !recallCal || value == null) return { status: "no-data" };
  const confidence = confidenceFor(n);
  const predictedGrade = Math.min(1, Math.max(0, value + cal.offset));
  if (predictedGrade >= input.goal) return { status: "on-track", predictedGrade, basedOn, graded: n, confidence };
  if (!model.curve) return { status: "no-curve" };
  const curve = model.curve;
  // In recall terms (the curve's units): where you are now, and where the goal is.
  const rNow = Math.max(0, predictedGrade - recallCal.offset);
  const rGoal = input.goal - recallCal.offset;
  const hGoal = hoursFor(curve, rGoal);
  if (hGoal == null)
    return { status: "ceiling", predictedGrade, ceilingGrade: Math.min(1, curve.ceiling + recallCal.offset), basedOn, graded: n, confidence };
  const remaining = (r: number) => Math.max(0, hGoal - (hoursFor(curve, Math.min(r, rGoal)) ?? hGoal)) * input.concepts;
  return {
    status: "hours",
    hours: remaining(rNow),
    low: remaining(rNow + cal.spread),
    high: remaining(Math.max(0, rNow - cal.spread)),
    predictedGrade,
    basedOn,
    graded: n,
    confidence,
  };
}

/** Your mock answers for an exam, split by how sure you were (blanks left out). */
export interface MockConfidence {
  sure: { correct: number; total: number };
  unsure: { correct: number; total: number };
}

/**
 * A grade predicted from how sure you were on the real exam: each sure question counts at your mock
 * accuracy when sure, each unsure one at your mock accuracy when unsure. Null when the mocks don't
 * have answers of a kind the exam needs (e.g. you were unsure on the exam but never on a mock).
 */
export function confidencePrediction(questions: number | null, unsure: number | null, mocks: MockConfidence | null | undefined) {
  if (!mocks || questions == null || unsure == null || questions < 1) return null;
  const sure = questions - unsure;
  if ((sure > 0 && !mocks.sure.total) || (unsure > 0 && !mocks.unsure.total)) return null;
  const sureAcc = mocks.sure.total ? mocks.sure.correct / mocks.sure.total : 0;
  const unsureAcc = mocks.unsure.total ? mocks.unsure.correct / mocks.unsure.total : 0;
  return { grade: (sure * sureAcc + unsure * unsureAcc) / questions, sureAccuracy: mocks.sure.total ? sureAcc : null, unsureAccuracy: mocks.unsure.total ? unsureAcc : null };
}

/** Share of answered mock questions you marked unsure. */
export const mockUnsureRate = (m: MockConfidence | null | undefined) => {
  const n = m ? m.sure.total + m.unsure.total : 0;
  return n ? m!.unsure.total / n : null;
};
