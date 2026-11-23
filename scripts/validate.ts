// npm run validate -- <course-id | course folder | question file>   (no argument: every course)
import fs from "node:fs";
import path from "node:path";
import { formatReport, resolveCourseDir, validateCourse } from "../shared/validate.ts";

const root = path.resolve(import.meta.dirname, "..", "courses");
const args = process.argv.slice(2);
const dirs = args.length
  ? args.map((a) => resolveCourseDir(a, root))
  : fs.readdirSync(root).map((d) => path.join(root, d)).filter((d) => fs.existsSync(path.join(d, "course.json")));

let failed = false;
for (const dir of dirs) {
  const r = validateCourse(dir);
  console.log(formatReport(r, path.basename(dir)));
  if (r.errors.length) failed = true;
}
process.exit(failed ? 1 : 0);
