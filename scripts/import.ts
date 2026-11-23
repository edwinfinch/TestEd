// npm run import -- [course-id | course folder]   (no argument: every course)
import { COURSES_DIR, openDb } from "../server/db.ts";
import { importAll, importCourse, type ImportResult } from "../server/importer.ts";
import { formatReport, resolveCourseDir } from "../shared/validate.ts";

const db = openDb();
const args = process.argv.slice(2);
const results: ImportResult[] = args.length
  ? args.map((a) => importCourse(db, resolveCourseDir(a, COURSES_DIR)))
  : importAll(db);

if (!results.length) console.log(`No courses found in ${COURSES_DIR}`);
for (const r of results) {
  console.log(formatReport(r, r.courseId));
  if (r.ok && r.changes) {
    const c = r.changes;
    console.log(
      `   imported: concepts +${c.conceptsAdded} ~${c.conceptsUpdated} retired ${c.conceptsRetired} · ` +
        `questions +${c.questionsAdded} ~${c.questionsUpdated} retired ${c.questionsRetired} · ` +
        `flags resolved ${c.flagsResolved} · seedings recorded ${c.seedingsRecorded}`,
    );
  }
}
process.exit(results.some((r) => !r.ok) ? 1 : 0);
