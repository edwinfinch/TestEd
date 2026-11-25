// npm run report -- <course-id> [--exam <id>] [--unit <id>] [--since YYYY-MM-DD]
// A compact report of the question bank and study history, for planning a top-up.
import { openDb } from "../server/db.ts";
import { ensureReviewState } from "../server/scheduler.ts";
import { buildReport } from "../server/report.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const courseId = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!courseId) {
  console.error("Usage: npm run report -- <course-id> [--exam <id>] [--unit <id>] [--since YYYY-MM-DD]");
  process.exit(1);
}
const db = openDb();
ensureReviewState(db);
console.log(buildReport(db, courseId, { examId: flag("exam"), unitId: flag("unit"), since: flag("since") }));
