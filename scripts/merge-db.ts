// npm run merge-db -- <other tester.db> [--dry-run]
// Merges study history from another copy of the database (e.g. your other computer's data/tester.db)
// into this one. Quit the app first. This copy is backed up to data/backups/ before anything changes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_DB_PATH, openDb } from "../server/db.ts";
import { mergeDatabases } from "../server/merge.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const src = args.find((a) => !a.startsWith("--"));
if (!src) {
  console.error("Usage: npm run merge-db -- <path to the other tester.db> [--dry-run]");
  process.exit(1);
}
const otherPath = path.resolve(src);
if (!fs.existsSync(otherPath)) {
  console.error(`Not found: ${otherPath}`);
  process.exit(1);
}
if (otherPath === path.resolve(DEFAULT_DB_PATH)) {
  console.error("That's this computer's own database; point at the copy from the other computer.");
  process.exit(1);
}

// The app keeps the database open; merging underneath it would be overwritten by what it holds in memory.
const port = Number(process.env.PORT ?? 4317);
const running = await fetch(`http://127.0.0.1:${port}/api/overview`).then(() => true, () => false);
if (running && !dryRun) {
  console.error(`TestEd is running (port ${port}). Quit it first, then run this again.`);
  process.exit(1);
}

// Work on a copy of the other database (with its -wal file, which can hold the latest answers),
// so the original is never changed or migrated.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tested-merge-"));
const otherCopy = path.join(tmp, "other.db");
for (const ext of ["", "-wal", "-shm"]) if (fs.existsSync(otherPath + ext)) fs.copyFileSync(otherPath + ext, otherCopy + ext);
const other = openDb(otherCopy);
const db = openDb();

if (!dryRun) {
  const dir = path.join(path.dirname(DEFAULT_DB_PATH), "backups");
  fs.mkdirSync(dir, { recursive: true });
  const backup = path.join(dir, `tester-before-merge-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
  db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  console.log(`Backed up this database to ${path.relative(process.cwd(), backup)}`);
}

const count = (d: typeof db, t: string) => (d.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
const before = { sessions: count(db, "sessions"), attempts: count(db, "attempts") };
const r = mergeDatabases(db, other, { dryRun });
other.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(dryRun ? "\nDry run — nothing was changed. The merge would:" : "\nMerged:");
console.log(`  sessions: ${before.sessions} here + ${r.sessionsAdded} new from the other copy (${r.sessionsShared} were already in both)`);
console.log(`  answers:  ${before.attempts} here + ${r.attemptsAdded} new from the other copy`);
if (r.flagsAdded) console.log(`  flags:    +${r.flagsAdded}`);
if (r.hooksAdded || r.hooksUpdated) console.log(`  memory hooks: +${r.hooksAdded} new, ${r.hooksUpdated} updated (newer edit kept)`);
if (r.goalsUpdated) console.log(`  grade goals: ${r.goalsUpdated} taken from the other copy (newer)`);
if (r.resultsUpdated) console.log(`  completed exams: ${r.resultsUpdated} taken from the other copy (new or newer)`);
if (r.studyLogged) console.log(`  logged study time: ${r.studyLogged} entr${r.studyLogged === 1 ? "y" : "ies"} added`);
const content = Object.entries(r.contentAdded);
if (content.length) console.log(`  course content only the other copy had: ${content.map(([t, n]) => `${n} ${t}`).join(", ")}`);
for (const [c, n] of Object.entries(r.reviewsReplayed)) console.log(`  ${c}: schedule rebuilt from ${n} reviews in time order`);
if (r.orphanAttempts) console.log(`  ⚠ ${r.orphanAttempts} answers are to questions no longer in the bank (kept in history only)`);
if (!dryRun) console.log("\nStart the app and your progress from both computers is there.");
