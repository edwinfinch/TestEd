import type { MyHook } from "../../server/hooks.ts";
import type { mockPaper } from "../../server/sessions.ts";
import type { answer, currentItem, revealRecall, reviewAttempt, summary } from "../../server/sessions.ts";
import type { history, overviewWithEstimates, progressWithEstimate } from "../../server/results.ts";

export type Overview = { courses: ReturnType<typeof overviewWithEstimates>; import: ImportStatus; app: { version: string; commit: string | null; deployedAt: string | null } };
export type CourseInfo = Overview["courses"][number];
export type ExamInfo = CourseInfo["exams"][number];
export type Current = ReturnType<typeof currentItem>;
export type Item = Extract<Current, { done: false }>;
export type AnswerResult = ReturnType<typeof answer>;
export type Summary = ReturnType<typeof summary>;
export type Review = ReturnType<typeof reviewAttempt>;
export type Progress = ReturnType<typeof progressWithEstimate>;
export type History = ReturnType<typeof history>;
export type Estimate = NonNullable<ExamInfo["estimate"]>;
export type Reveal = ReturnType<typeof revealRecall>;
export type McqResult = Exclude<AnswerResult, { format: "recall" }>;
export type RecallResult = Extract<AnswerResult, { format: "recall" }>;
export type { MyHook };
export type MockPaper = ReturnType<typeof mockPaper>;
export type SelfGrade = "missed" | "partial" | "got_it";
export interface ImportStatus {
  at: string;
  results: {
    courseId: string;
    ok: boolean;
    errors: { where: string; message: string }[];
    warnings: number;
    changes: Record<string, number> | null;
  }[];
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: `Server error (${res.status})` }));
  // Signed out on the server (cookie expired or password changed): go to the sign-in page.
  if (res.status === 401 && data.signedOut) window.location.assign("/login");
  if (!res.ok) throw new Error(data.error ?? `Server error (${res.status})`);
  return data as T;
}

export const api = {
  overview: () => call<Overview>("GET", "/api/overview"),
  reimport: () => call<ImportStatus>("POST", "/api/import"),
  startSession: (courseId: string, examId: string, size: number, kind: string = "daily", units?: string[], minutes?: number) =>
    call<{ sessionId: number; size: number; note: string | null }>("POST", "/api/sessions", { courseId, examId, size, kind, units, minutes }),
  progress: (courseId: string, examId: string) => call<Progress>("GET", `/api/progress/${encodeURIComponent(courseId)}/${encodeURIComponent(examId)}`),
  current: (id: number) => call<Current>("GET", `/api/sessions/${id}/current`),
  reveal: (id: number, questionId: string) => call<Reveal>("GET", `/api/sessions/${id}/reveal?questionId=${encodeURIComponent(questionId)}`),
  exportTyped: (id: number) => call<{ count: number; markdown: string; file: string | null }>("POST", `/api/sessions/${id}/export`),
  answer: (
    id: number,
    body: { questionId: string; response: string | { text: string; selfGrade: SelfGrade; keyPointsHit: number[] }; confidence?: "sure" | "unsure"; responseMs: number },
  ) =>
    call<AnswerResult>("POST", `/api/sessions/${id}/answer`, body),
  review: (id: number, at: { before?: number; after?: number }) =>
    call<Review>(
      "GET",
      `/api/sessions/${id}/review?${new URLSearchParams(Object.entries(at).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]))}`,
    ),
  pause: (id: number, paused: boolean) => call<{ pausedAt: string | null; endsAt: string }>("POST", `/api/sessions/${id}/pause`, { paused }),
  recordBreak: (id: number, ms: number) => call<{ at: string; ms: number }>("POST", `/api/sessions/${id}/break`, { ms }),
  logStudy: (body: { courseId: string; examId: string; at: string; minutes: number; note?: string }) => call<Progress["studyLog"]>("POST", "/api/study-log", body),
  deleteStudyLog: (id: number) => call<Progress["studyLog"]>("DELETE", `/api/study-log/${id}`),
  end: (id: number) => call<{ ok: true }>("POST", `/api/sessions/${id}/end`),
  summary: (id: number) => call<Summary>("GET", `/api/sessions/${id}/summary`),
  startMock: (courseId: string, examId: string, size: number) => call<{ sessionId: number; size: number }>("POST", "/api/mocks", { courseId, examId, size }),
  discardMock: (id: number) => call<{ ok: true }>("DELETE", `/api/mocks/${id}`),
  mock: (id: number) => call<MockPaper>("GET", `/api/mocks/${id}`),
  submitMock: (id: number, answers: { questionId: string; response: string | null; unsure: boolean; crossed: string[] }[]) =>
    call<MockPaper>("POST", `/api/mocks/${id}/submit`, { answers }),
  setGoal: (courseId: string, examId: string, goal: number | null) => call<{ goal: number | null }>("PUT", "/api/goals", { courseId, examId, goal }),
  completeExam: (body: { courseId: string; examId: string; grade: number | null; questions: number | null; unsure: number | null }) =>
    call<{ ok: true }>("POST", "/api/results", body),
  updateResult: (body: { courseId: string; examId: string; grade?: number | null; include?: boolean; questions?: number | null; unsure?: number | null }) => call<{ ok: true }>("PATCH", "/api/results", body),
  history: () => call<History>("GET", "/api/history"),
  hooks: (courseId: string, questionId: string) =>
    call<MyHook[]>("GET", `/api/hooks?${new URLSearchParams({ course: courseId, question: questionId })}`),
  saveHook: (body: { courseId: string; questionId: string; scope: "concept" | "question"; text: string }) => call<MyHook[]>("POST", "/api/hooks", body),
  flag: (body: { courseId: string; questionId: string; attemptId?: number; reason: string; note?: string }) =>
    call<{ ok: true }>("POST", "/api/flags", body),
};
