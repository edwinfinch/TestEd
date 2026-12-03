// v0.6: average over recent sessions, study time per hour (for the per-day chart).
import assert from "node:assert/strict";
import { test } from "node:test";
import { recentAverage, RECENT_SESSIONS } from "../server/sessions.ts";

test("the recent average pools answers, so a short lucky session counts for little", () => {
  assert.equal(RECENT_SESSIONS, 5);
  assert.equal(recentAverage([]), null);
  assert.equal(recentAverage([{ correct: 5, total: 5 }]), null); // one session: nothing to average yet
  const avg = recentAverage([
    { correct: 5, total: 5 }, // 100% on a 5-question session
    { correct: 12, total: 20 },
    { correct: 14, total: 20 },
  ])!;
  assert.equal(avg.sessions, 3);
  assert.equal(avg.correct, 31);
  assert.equal(avg.total, 45);
  assert.ok(Math.abs(avg.pct - 31 / 45) < 1e-9); // 69%, not the 77% a plain mean of percentages gives
});
