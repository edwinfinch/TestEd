// Where TestEd is deployed: read from .deploy.json (not in Git; see README "Running on a server").
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "../../server/db.ts";

export interface Target {
  host: string; // user@host
  port?: number; // SSH port
  identity?: string; // SSH key file
  dir: string; // app folder on the server (replaced on every deploy)
  dataDir: string; // database, password and backups (never touched by a deploy)
  nodeBin: string; // folder holding node and npm on the server
  appPort: number; // the app listens on 127.0.0.1:<appPort>; nginx proxies to it
  url?: string; // public address, for messages
}

export function loadTarget(): Target {
  const file = path.join(ROOT, ".deploy.json");
  if (!fs.existsSync(file)) {
    console.error("No .deploy.json. See README → Running on a server.");
    process.exit(1);
  }
  const t = JSON.parse(fs.readFileSync(file, "utf8")) as Target;
  if (t.identity?.startsWith("~")) t.identity = path.join(os.homedir(), t.identity.slice(1));
  for (const k of ["dir", "dataDir"] as const)
    if (!/^\/[\w.-]+\/[\w.-]+/.test(t[k])) throw new Error(`.deploy.json "${k}" must be an absolute path at least two folders deep`);
  return t;
}

export const sshArgs = (t: Target) => [...(t.identity ? ["-i", t.identity] : []), ...(t.port ? ["-p", String(t.port)] : []), "-o", "BatchMode=yes"];
export const rsyncShell = (t: Target) => ["ssh", ...sshArgs(t)].map((a) => (/\s/.test(a) ? `'${a}'` : a)).join(" ");
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Run a shell command on the server, with the server's Node on PATH. */
export function remote(t: Target, command: string, opts: { capture?: boolean; tty?: boolean } = {}) {
  const r = spawnSync("ssh", [...sshArgs(t), ...(opts.tty ? ["-t"] : []), t.host, `export PATH=${q(t.nodeBin)}:$PATH; ${command}`], {
    stdio: opts.capture ? ["inherit", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`Command failed on the server (exit ${r.status}).`);
  return r.stdout ?? "";
}

export function local(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { stdio: "inherit", cwd: ROOT });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed (exit ${r.status}).`);
}
