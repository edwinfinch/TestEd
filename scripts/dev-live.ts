// npm run dev:live            — pull a fresh snapshot of the server's database and run the dev
//                               servers (hot reload) against a scratch copy of it.
// npm run dev:live -- --keep  — reuse the last scratch copy (keeps what you did in it last time).
// Nothing you do here reaches the server; your real history is untouched.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../server/db.ts";

const devDb = path.join(ROOT, "data", "dev", "tester.db");
const keep = process.argv.includes("--keep") && fs.existsSync(devDb);

if (!keep) {
  const r = spawnSync("npm", ["run", "-s", "backup"], { cwd: ROOT, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
  if (r.status !== 0) process.exit(r.status ?? 1);
  const saved = r.stdout.match(/Saved (\S+)/)?.[1];
  if (!saved) throw new Error("Couldn't find the snapshot that backup saved.");
  fs.mkdirSync(path.dirname(devDb), { recursive: true });
  for (const ext of ["", "-wal", "-shm"]) fs.rmSync(devDb + ext, { force: true });
  fs.copyFileSync(path.join(ROOT, saved), devDb);
  console.log(`Using a scratch copy of the server's data (${path.relative(ROOT, devDb)}).`);
} else console.log(`Reusing ${path.relative(ROOT, devDb)}.`);

console.log("UI: http://localhost:5173 (hot reload) · no sign-in locally\n");
// The UI proxies /api to 4317, so pin the API there (a preview tool may set PORT for the UI).
const child = spawn("npm", ["run", "dev"], { cwd: ROOT, stdio: "inherit", env: { ...process.env, TESTER_DB: devDb, PORT: "4317" } });
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => child.kill(sig));
