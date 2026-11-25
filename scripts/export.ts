// npm run export -- <session-id>   (no argument: the most recent session with typed answers)
// Prints the session's typed answers as Markdown and saves them under exports/<course>/.
import { openDb } from "../server/db.ts";
import { exportTypedAnswers } from "../server/report.ts";

const db = openDb();
const arg = process.argv[2];
const id = arg
  ? Number(arg)
  : (db.prepare("SELECT session_id AS id FROM attempts WHERE format = 'recall' ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined)?.id;
if (!id) {
  console.error("No session with typed answers yet.");
  process.exit(1);
}
const r = exportTypedAnswers(db, id);
console.log(r.markdown);
console.error(r.file ? `\nSaved ${r.count} typed answer(s) to ${r.file}` : "\nNo typed answers in that session.");
