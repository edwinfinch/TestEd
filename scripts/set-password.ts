// npm run set-password  — choose the password for signing in to TestEd on a server.
// Stored only as a scrypt hash next to the database. Setting a new one signs every browser out.
import path from "node:path";
import readline from "node:readline";
import { Writable } from "node:stream";
import { authFile, setPassword } from "../server/auth.ts";
import { DEFAULT_DB_PATH } from "../server/db.ts";

let muted = false;
const out = new Writable({ write: (chunk, _enc, cb) => (muted || process.stdout.write(chunk), cb()) });
const rl = readline.createInterface({ input: process.stdin, output: out, terminal: true });
const ask = (q: string) =>
  new Promise<string>((resolve) => {
    process.stdout.write(q);
    muted = true;
    rl.question("", (a) => {
      muted = false;
      process.stdout.write("\n");
      resolve(a);
    });
  });

const dataDir = path.dirname(DEFAULT_DB_PATH);
const a = await ask("New password (at least 10 characters): ");
const b = await ask("Same password again: ");
rl.close();
if (a !== b) {
  console.error("Those didn't match. Nothing changed.");
  process.exit(1);
}
try {
  setPassword(dataDir, a);
} catch (e) {
  console.error((e as Error).message, "Nothing changed.");
  process.exit(1);
}
console.log(`Password saved (${authFile(dataDir)}). Any browser that was signed in will need to sign in again.`);
