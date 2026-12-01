// npm run remote -- <command>  — run a TestEd command against the server's database.
//   report psych-257 [--exam …]   question-bank report (what to top up)
//   import                        re-import the question banks now (also happens on every deploy)
//   set-password                  choose the sign-in password (asks on the server; nothing passes through here)
//   merge-db <file on this Mac>   merge another copy of the database into the server's
//   export [session-id]           a session's typed answers as Markdown
//   logs                          the app's recent log
//   status                        is it running?
import path from "node:path";
import { loadTarget, local, q, remote, rsyncShell } from "./lib/target.ts";

const t = loadTarget();
const [cmd, ...rest] = process.argv.slice(2);
const npm = (script: string, args: string[], tty = false) =>
  remote(t, `cd ${q(t.dir)} && TESTER_DB=${q(path.posix.join(t.dataDir, "tester.db"))} npm run -s ${script} -- ${args.map(q).join(" ")}`, { tty });

switch (cmd) {
  case "report":
  case "export":
    npm(cmd, rest);
    break;
  case "import":
    npm("import", rest);
    remote(t, "pm2 reload tested >/dev/null"); // the running app re-reads the banks as it restarts
    break;
  case "set-password":
    npm("set-password", [], true);
    break;
  case "merge-db": {
    const file = rest[0];
    if (!file) throw new Error("Which file? npm run remote -- merge-db <path>");
    const up = path.posix.join(t.dataDir, "incoming.db");
    local("rsync", ["-az", "-e", rsyncShell(t), path.resolve(file), `${t.host}:${up}`]);
    remote(t, "pm2 stop tested >/dev/null");
    try {
      npm("merge-db", [up, ...rest.slice(1)]);
    } finally {
      remote(t, `rm -f ${q(up)}; pm2 start tested >/dev/null`);
    }
    break;
  }
  case "logs":
    remote(t, "pm2 logs tested --lines 60 --nostream");
    break;
  case "status":
    remote(t, "pm2 describe tested | grep -E 'status|uptime|restarts|memory' | head -6");
    break;
  default:
    console.error("Usage: npm run remote -- report|import|set-password|merge-db|export|logs|status …");
    process.exit(1);
}
