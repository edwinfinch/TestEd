// npm run deploy                 — build, check the question banks, copy the app and courses/ to the
//                                  server, install dependencies if they changed, and restart it.
// npm run deploy -- --upload-db  — the first time only: also copy this Mac's data/tester.db up.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { COURSES_DIR, ROOT } from "../server/db.ts";
import { sha } from "../server/importer.ts";
import { pdfPageCount } from "../server/coverage.ts";
import { MANIFEST_FILE, type SourceInfo } from "../shared/sources.ts";
import { unitSourcePath, validateCourse } from "../shared/validate.ts";
import { loadTarget, local, q, remote, rsyncShell, type Target } from "./lib/target.ts";

const t: Target = loadTarget();
const uploadDb = process.argv.includes("--upload-db");

// 1. Question banks must be valid, and record each source file's fingerprint and page count.
const courseDirs = fs.readdirSync(COURSES_DIR).map((d) => path.join(COURSES_DIR, d)).filter((d) => fs.existsSync(path.join(d, "course.json")));
for (const dir of courseDirs) {
  const r = validateCourse(dir);
  if (r.errors.length || !r.loaded) {
    console.error(`${path.basename(dir)} has errors; run npm run validate -- ${path.basename(dir)}. Nothing deployed.`);
    process.exit(1);
  }
  const manifest: Record<string, SourceInfo> = {};
  for (const u of r.loaded.course.units) {
    const src = unitSourcePath(r.loaded.course, u);
    if (!src || !fs.existsSync(src)) continue;
    manifest[u.id] = { sha: sha(fs.readFileSync(src)), pages: src.toLowerCase().endsWith(".pdf") ? pdfPageCount(src) : null };
  }
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
}

// 2. Build the web UI here (the server is small; it only runs the app).
local("npx", ["vite", "build", "--logLevel", "warn"]);

// 3. Copy the app and courses (mirrored: files deleted here are deleted there; node_modules and
//    ecosystem.config.cjs on the server are left alone because they are excluded).
remote(t, `mkdir -p ${q(t.dir)} ${q(t.dataDir)}/backups`);
local("rsync", [
  "-az", "--delete", "-e", rsyncShell(t),
  "--include=/package.json", "--include=/package-lock.json", "--include=/tsconfig.json",
  "--include=/server/***", "--include=/shared/***", "--include=/formats/***", "--include=/scripts/***",
  "--include=/web/", "--include=/web/dist/***", "--include=/courses/***",
  "--exclude=/node_modules/", "--exclude=*",
  `${ROOT}/`, `${t.host}:${t.dir}/`,
]);

// 4. The PM2 process definition (the password and database live in dataDir, outside the app folder).
const ecosystem = `module.exports = { apps: [{
  name: "tested",
  cwd: ${JSON.stringify(t.dir)},
  script: "server/main.ts",
  interpreter: ${JSON.stringify(path.posix.join(t.nodeBin, "node"))},
  node_args: "--disable-warning=ExperimentalWarning --import tsx",
  env: { NODE_ENV: "production", PORT: "${t.appPort}", TESTER_DB: ${JSON.stringify(path.posix.join(t.dataDir, "tester.db"))}, TESTED_LOGIN: "1" },
  max_memory_restart: "300M",
  time: true,
}] };
`;
remote(t, `cat > ${q(t.dir)}/ecosystem.config.cjs <<'EOF_ECO'\n${ecosystem}EOF_ECO`);

// 5. Dependencies, only when the lock file changed.
const lockSha = crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, "package-lock.json"))).digest("hex");
remote(t, `cd ${q(t.dir)} && if [ "$(cat node_modules/.lock-sha 2>/dev/null)" != "${lockSha}" ]; then echo "Installing dependencies…"; npm ci --omit=dev --no-audit --no-fund --loglevel=error && echo ${lockSha} > node_modules/.lock-sha; fi`);

// 6. First time: bring this Mac's database up (never over an existing one).
if (uploadDb) {
  const exists = remote(t, `test -e ${q(t.dataDir)}/tester.db && echo yes || echo no`, { capture: true }).trim();
  if (exists === "yes") {
    console.error("The server already has a database; not replacing it. (Merge instead: npm run remote -- merge-db <file>.)");
    process.exit(1);
  }
  const snap = path.join(ROOT, "data", "upload.db");
  fs.rmSync(snap, { force: true });
  local("sqlite3", [path.join(ROOT, "data", "tester.db"), `VACUUM INTO '${snap}'`]);
  local("rsync", ["-az", "-e", rsyncShell(t), snap, `${t.host}:${t.dataDir}/tester.db`]);
  fs.rmSync(snap);
  console.log("Uploaded this Mac's database.");
}

// Nightly snapshot of the database at 04:15 server time, keeping the last 14 (added once).
const cronLine = `15 4 * * * cd ${t.dir} && PATH=${t.nodeBin}:$PATH TESTER_DB=${path.posix.join(t.dataDir, "tester.db")} npm run -s backup -- --here >/dev/null 2>>${path.posix.join(t.dataDir, "backups", "errors.log")} # tested-backup`;
remote(t, `(crontab -l 2>/dev/null | grep -v '# tested-backup'; echo ${q(cronLine)}) | crontab -`);

// 7. Restart (the server imports the question banks as it starts), keep it across reboots, and check it.
remote(t, `cd ${q(t.dir)} && pm2 startOrReload ecosystem.config.cjs --update-env >/dev/null && pm2 save >/dev/null`);
const hasPassword = remote(t, `test -e ${q(t.dataDir)}/auth.json && echo yes || echo no`, { capture: true }).trim() === "yes";
const status = remote(t, `for i in 1 2 3 4 5 6 7 8 9 10; do s=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${t.appPort}/login); [ "$s" = 200 ] && break; sleep 1; done; echo $s`, { capture: true }).trim();
if (status !== "200") {
  console.error(`The app didn't come up (HTTP ${status}). Logs: npm run remote -- logs`);
  process.exit(1);
}
console.log(`\nDeployed${t.url ? ` to ${t.url}` : ""}.`);
if (!hasPassword) console.log("No password yet: run  npm run remote -- set-password");
