// npm run deploy                 — ship main's committed code plus your current courses/ to the server.
// npm run deploy -- --upload-db  — the first time only: also copy this Mac's data/tester.db up.
// npm run deploy -- --ref v0.4.0 — roll back: ship an earlier tag or commit instead of main.
//
// What runs on the server is always a clean export of `main`, type-checked and tested first, so a
// half-built branch or uncommitted edit can never go live. Question banks come from this folder's
// courses/ (they aren't in Git), so seeding can be deployed from any branch.
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { COURSES_DIR, ROOT } from "../server/db.ts";
import { sha } from "../server/importer.ts";
import { pdfPageCount } from "../server/coverage.ts";
import { MANIFEST_FILE, readManifest, type SourceInfo } from "../shared/sources.ts";
import { unitSourcePath, validateCourse } from "../shared/validate.ts";
import { loadTarget, local, q, remote, rsyncShell, type Target } from "./lib/target.ts";

const refArg = process.argv.indexOf("--ref");
const RELEASE_BRANCH = refArg > 0 && process.argv[refArg + 1] ? process.argv[refArg + 1] : "main";
const CODE_PATHS = ["server", "shared", "formats", "scripts", "web", "tests", "package.json", "package-lock.json", "tsconfig.json", "vite.config.ts"];

const t: Target = loadTarget();
const uploadDb = process.argv.includes("--upload-db");
const git = (...args: string[]) => {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
};

// 1. What's being shipped, and a note if it isn't what's in this folder.
const commit = git("rev-parse", "--short", RELEASE_BRANCH);
const describe = git("describe", "--tags", "--always", RELEASE_BRANCH);
const branch = git("branch", "--show-current");
const dirty = git("status", "--porcelain", "--", ...CODE_PATHS);
const ahead = branch && branch !== RELEASE_BRANCH ? git("rev-list", "--count", `${RELEASE_BRANCH}..HEAD`) : "0";
console.log(`Deploying ${RELEASE_BRANCH} at ${describe} (${commit}) with the question banks in courses/.`);
if (RELEASE_BRANCH === "main" && (branch !== RELEASE_BRANCH || dirty))
  console.log(
    `  Not included: ${[
      branch !== RELEASE_BRANCH && Number(ahead) > 0 && `${ahead} commit(s) on ${branch}`,
      dirty && "uncommitted code changes",
    ]
      .filter(Boolean)
      .join(" and ") || "nothing from this branch"}. Merge into ${RELEASE_BRANCH} to ship code.`,
  );

// 2. Question banks must be valid; record each source file's fingerprint and page count.
const courseDirs = fs.readdirSync(COURSES_DIR).map((d) => path.join(COURSES_DIR, d)).filter((d) => fs.existsSync(path.join(d, "course.json")));
for (const dir of courseDirs) {
  const r = validateCourse(dir);
  if (r.errors.length || !r.loaded) {
    console.error(`${path.basename(dir)} has errors; run npm run validate -- ${path.basename(dir)}. Nothing deployed.`);
    process.exit(1);
  }
  // Sources that aren't on this computer keep the entry from the last deploy (from wherever they were).
  const previous = readManifest(dir);
  const manifest: Record<string, SourceInfo> = {};
  for (const u of r.loaded.course.units) {
    const src = unitSourcePath(r.loaded.course, u);
    if (!src || !fs.existsSync(src)) {
      if (previous[u.id]) manifest[u.id] = previous[u.id];
      continue;
    }
    manifest[u.id] = { sha: sha(fs.readFileSync(src)), pages: src.toLowerCase().endsWith(".pdf") ? pdfPageCount(src) : null };
  }
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
}

// 3. Export main into a clean build folder, then type-check, test and build it there.
const build = path.join(ROOT, "data", "deploy-build");
fs.rmSync(build, { recursive: true, force: true });
fs.mkdirSync(build, { recursive: true });
const archive = spawnSync("sh", ["-c", `git archive ${RELEASE_BRANCH} | tar -x -C ${q(build)}`], { cwd: ROOT, stdio: "inherit" });
if (archive.status !== 0) throw new Error("Couldn't export main.");
const sameLock = fs.readFileSync(path.join(build, "package-lock.json")).equals(fs.readFileSync(path.join(ROOT, "package-lock.json")));
if (sameLock) fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(build, "node_modules"), "dir");
const inBuild = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { cwd: build, stdio: "inherit", env: { ...process.env, TESTER_COURSES: COURSES_DIR } });
  if (r.status !== 0) {
    console.error(`\n${cmd} ${args.join(" ")} failed on ${RELEASE_BRANCH}. Nothing deployed.`);
    process.exit(1);
  }
};
if (!sameLock) inBuild("npm", ["ci", "--no-audit", "--no-fund", "--loglevel=error"]);
console.log("Type-checking and testing main…");
inBuild("npx", ["tsc", "--noEmit"]);
inBuild("npm", ["test", "--silent"]);
inBuild("npx", ["vite", "build", "--logLevel", "warn"]);
fs.writeFileSync(path.join(build, "VERSION.json"), JSON.stringify({ version: describe, commit, deployedAt: new Date().toISOString() }) + "\n");

// 4. Snapshot the server's database before anything changes (kept: the last 5).
remote(t, `mkdir -p ${q(t.dir)} ${q(t.dataDir)}/backups`);
const db = path.posix.join(t.dataDir, "tester.db");
const snap = path.posix.join(t.dataDir, "backups", `predeploy-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.db`);
remote(
  t,
  `if [ -e ${q(db)} ]; then node -e ${q(`new (require("node:sqlite").DatabaseSync)(process.argv[1]).exec("VACUUM INTO '" + process.argv[2] + "'")`)} ${q(db)} ${q(snap)} 2>/dev/null && echo "Snapshot: ${path.posix.basename(snap)}"; ls -1t ${q(t.dataDir)}/backups/predeploy-*.db 2>/dev/null | tail -n +6 | xargs -r rm --; fi`,
);

// 5. Copy the app (from the build) and courses (from here); mirrored, so deleted files go too.
//    node_modules and ecosystem.config.cjs on the server are left alone.
local("rsync", [
  "-az", "--delete", "-e", rsyncShell(t),
  "--include=/package.json", "--include=/package-lock.json", "--include=/tsconfig.json", "--include=/VERSION.json",
  "--include=/server/***", "--include=/shared/***", "--include=/formats/***", "--include=/scripts/***",
  "--include=/web/", "--include=/web/dist/***", "--include=/courses/",
  "--exclude=*",
  `${build}/`, `${t.host}:${t.dir}/`,
]);
local("rsync", ["-az", "--delete", "-e", rsyncShell(t), `${COURSES_DIR}/`, `${t.host}:${t.dir}/courses/`]);

// 6. The PM2 process definition (the password and database live in dataDir, outside the app folder).
const ecosystem = `module.exports = { apps: [{
  name: "tested",
  cwd: ${JSON.stringify(t.dir)},
  script: "server/main.ts",
  interpreter: ${JSON.stringify(path.posix.join(t.nodeBin, "node"))},
  node_args: "--disable-warning=ExperimentalWarning --import tsx",
  env: { NODE_ENV: "production", PORT: "${t.appPort}", TESTER_DB: ${JSON.stringify(db)}, TESTED_LOGIN: "1" },
  max_memory_restart: "300M",
  time: true,
}] };
`;
remote(t, `cat > ${q(t.dir)}/ecosystem.config.cjs <<'EOF_ECO'\n${ecosystem}EOF_ECO`);

// 7. Dependencies, only when the lock file changed.
const lockSha = crypto.createHash("sha256").update(fs.readFileSync(path.join(build, "package-lock.json"))).digest("hex");
remote(t, `cd ${q(t.dir)} && if [ "$(cat node_modules/.lock-sha 2>/dev/null)" != "${lockSha}" ]; then echo "Installing dependencies…"; npm ci --omit=dev --no-audit --no-fund --loglevel=error && echo ${lockSha} > node_modules/.lock-sha; fi`);

// 8. First time: bring this Mac's database up (never over an existing one).
if (uploadDb) {
  const exists = remote(t, `test -e ${q(db)} && echo yes || echo no`, { capture: true }).trim();
  if (exists === "yes") {
    console.error("The server already has a database; not replacing it. (Merge instead: npm run remote -- merge-db <file>.)");
    process.exit(1);
  }
  const up = path.join(ROOT, "data", "upload.db");
  fs.rmSync(up, { force: true });
  local("sqlite3", [path.join(ROOT, "data", "tester.db"), `VACUUM INTO '${up}'`]);
  local("rsync", ["-az", "-e", rsyncShell(t), up, `${t.host}:${db}`]);
  fs.rmSync(up);
  console.log("Uploaded this Mac's database.");
}

// Nightly snapshot of the database at 04:15 server time, keeping the last 14 (added once).
const cronLine = `15 4 * * * cd ${t.dir} && PATH=${t.nodeBin}:$PATH TESTER_DB=${db} npm run -s backup -- --here >/dev/null 2>>${path.posix.join(t.dataDir, "backups", "errors.log")} # tested-backup`;
remote(t, `(crontab -l 2>/dev/null | grep -v '# tested-backup'; echo ${q(cronLine)}) | crontab -`);

// 9. Restart (the server imports the question banks as it starts), keep it across reboots, and check it.
remote(t, `cd ${q(t.dir)} && pm2 startOrReload ecosystem.config.cjs --update-env >/dev/null && pm2 save >/dev/null`);
const hasPassword = remote(t, `test -e ${q(t.dataDir)}/auth.json && echo yes || echo no`, { capture: true }).trim() === "yes";
const status = remote(t, `for i in 1 2 3 4 5 6 7 8 9 10; do s=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${t.appPort}/login); [ "$s" = 200 ] && break; sleep 1; done; echo $s`, { capture: true }).trim();
fs.rmSync(build, { recursive: true, force: true });
if (status !== "200") {
  console.error(`The app didn't come up (HTTP ${status}). Logs: npm run remote -- logs\nTo roll back: npm run deploy -- --ref <previous tag> (the database from just before this deploy is backups/${path.posix.basename(snap)}).`);
  process.exit(1);
}
console.log(`\nDeployed ${describe}${t.url ? ` to ${t.url}` : ""}.`);
if (!hasPassword) console.log("No password yet: run  npm run remote -- set-password");
