// npm run backup          — on your Mac: snapshot the server's database and copy it to data/backups/server/.
// npm run backup -- --here — on the server (nightly, from cron): snapshot into <data dir>/backups, keep 14.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_DB_PATH, ROOT } from "../server/db.ts";

const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");

if (process.argv.includes("--here")) {
  const dir = path.join(path.dirname(DEFAULT_DB_PATH), "backups");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `tester-${stamp}.db`);
  new DatabaseSync(DEFAULT_DB_PATH).exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const old = fs.readdirSync(dir).filter((f) => /^tester-.*\.db$/.test(f)).sort().slice(0, -14);
  for (const f of old) fs.rmSync(path.join(dir, f));
  console.log(file);
} else {
  const { loadTarget, local, q, remote, rsyncShell } = await import("./lib/target.ts");
  const t = loadTarget();
  const file = remote(t, `cd ${q(t.dir)} && TESTER_DB=${q(path.posix.join(t.dataDir, "tester.db"))} npm run -s backup -- --here`, { capture: true }).trim().split("\n").pop()!;
  const dest = path.join(ROOT, "data", "backups", "server");
  fs.mkdirSync(dest, { recursive: true });
  local("rsync", ["-az", "-e", rsyncShell(t), `${t.host}:${file}`, dest + "/"]);
  console.log(`Saved ${path.join("data/backups/server", path.basename(file))}`);
}
