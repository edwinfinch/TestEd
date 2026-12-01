// Password login for when TestEd runs on a server. Off unless TESTED_LOGIN=1 (running locally on
// your Mac needs no login). One password, stored only as a scrypt hash in <data dir>/auth.json,
// set with `npm run set-password`. A signed cookie keeps a browser signed in; setting a new
// password signs every browser out.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context, Hono, Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

export const LOGIN_ENABLED = process.env.TESTED_LOGIN === "1";
const COOKIE = "tested_session";
const REMEMBER_DAYS = 180;
const SESSION_HOURS = 12; // without "remember this device": a browser-session cookie, and at most this long

interface AuthFile {
  salt: string; // hex
  hash: string; // hex, scrypt(password, salt)
  secret: string; // hex, signs session cookies
  setAt: string;
}

export const authFile = (dataDir: string) => path.join(dataDir, "auth.json");

const scrypt = (password: string, salt: Buffer) => crypto.scryptSync(password.normalize("NFKC"), salt, 64, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export function setPassword(dataDir: string, password: string) {
  if (password.length < 10) throw new Error("Use at least 10 characters.");
  const salt = crypto.randomBytes(16);
  const auth: AuthFile = {
    salt: salt.toString("hex"),
    hash: scrypt(password, salt).toString("hex"),
    secret: crypto.randomBytes(32).toString("hex"),
    setAt: new Date().toISOString(),
  };
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(authFile(dataDir), JSON.stringify(auth, null, 2) + "\n", { mode: 0o600 });
}

function loadAuth(dataDir: string): AuthFile | null {
  try {
    return JSON.parse(fs.readFileSync(authFile(dataDir), "utf8"));
  } catch {
    return null;
  }
}

export function checkPassword(auth: AuthFile, password: string): boolean {
  const got = scrypt(password, Buffer.from(auth.salt, "hex"));
  const want = Buffer.from(auth.hash, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const sign = (secret: string, payload: string) => crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(payload).digest("base64url");

export function makeToken(secret: string, expires: number): string {
  const payload = String(expires);
  return `${payload}.${sign(secret, payload)}`;
}

export function validToken(secret: string, token: string | undefined, now = Date.now()): boolean {
  if (!token) return false;
  const [payload, mac] = token.split(".");
  if (!payload || !mac) return false;
  const want = Buffer.from(sign(secret, payload));
  const got = Buffer.from(mac);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return false;
  return Number(payload) > now;
}

/** Failed-guess limits: per address and overall, over a sliding window. */
export class Throttle {
  private fails = new Map<string, number[]>();
  constructor(
    private perKey = 5,
    private overall = 30,
    private windowMs = 15 * 60_000,
  ) {}
  private recent(key: string, now: number) {
    const list = (this.fails.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.fails.set(key, list);
    return list;
  }
  blocked(key: string, now = Date.now()) {
    return this.recent(key, now).length >= this.perKey || this.recent("*", now).length >= this.overall;
  }
  fail(key: string, now = Date.now()) {
    this.recent(key, now).push(now);
    this.recent("*", now).push(now);
  }
  clear(key: string) {
    this.fails.delete(key);
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);

function loginPage(message?: string) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>TestEd · Sign in</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f5f1; --card:#fff; --ink:#1d1d1b; --muted:#6b6a65; --line:#dedbd2; --accent:#2f6f5e; --err:#a33a2a; }
  @media (prefers-color-scheme: dark) { :root { --bg:#161614; --card:#1f1f1c; --ink:#eceae4; --muted:#a19f97; --line:#34332f; --accent:#6fb8a3; --err:#e48a7a; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--ink);
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding:16px; }
  form { width:100%; max-width:340px; background:var(--card); border:1px solid var(--line); border-radius:12px; padding:28px; }
  h1 { font-size:20px; margin:0 0 4px; } p { margin:0 0 20px; color:var(--muted); font-size:14px; }
  label { display:block; font-size:14px; margin-bottom:6px; }
  input[type=password] { width:100%; font:inherit; padding:10px 12px; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--ink); }
  .row { display:flex; align-items:center; gap:8px; margin:14px 0 20px; font-size:14px; color:var(--muted); }
  button { width:100%; font:inherit; font-weight:600; padding:10px; border:0; border-radius:8px; background:var(--accent); color:#fff; cursor:pointer; }
  .err { color:var(--err); font-size:14px; margin:0 0 14px; }
</style></head>
<body><form method="post" action="/login">
  <h1>Test<span style="color:var(--accent)">Ed</span></h1>
  <p>Sign in to keep practising.</p>
  ${message ? `<div class="err" role="alert">${esc(message)}</div>` : ""}
  <label for="pw">Password</label>
  <input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>
  <label class="row"><input type="checkbox" name="remember" value="1" checked> Remember this device</label>
  <button type="submit">Sign in</button>
</form></body></html>`;
}

/** Adds /login and /logout, and requires a signed-in browser for everything else. */
export function installAuth(app: Hono, dataDir: string) {
  const throttle = new Throttle();
  const clientKey = (c: Context) => c.req.header("x-real-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0].trim() ?? "local";
  const secure = (c: Context) => c.req.header("x-forwarded-proto") === "https" || new URL(c.req.url).protocol === "https:";

  app.get("/login", (c) => c.html(loginPage()));

  app.post("/login", async (c) => {
    const auth = loadAuth(dataDir);
    if (!auth) return c.html(loginPage("No password has been set on the server yet."), 503);
    const key = clientKey(c);
    if (throttle.blocked(key)) return c.html(loginPage("Too many wrong guesses. Wait 15 minutes and try again."), 429);
    const form = await c.req.parseBody();
    const password = typeof form.password === "string" ? form.password : "";
    if (!checkPassword(auth, password)) {
      throttle.fail(key);
      return c.html(loginPage("That password isn't right."), 401);
    }
    throttle.clear(key);
    const remember = form.remember === "1";
    const expires = Date.now() + (remember ? REMEMBER_DAYS * 86_400_000 : SESSION_HOURS * 3_600_000);
    setCookie(c, COOKIE, makeToken(auth.secret, expires), {
      httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/",
      ...(remember ? { maxAge: REMEMBER_DAYS * 86_400 } : {}),
    });
    return c.redirect("/", 303);
  });

  app.get("/logout", (c) => {
    deleteCookie(c, COOKIE, { path: "/" });
    return c.redirect("/login", 303);
  });

  app.use("*", async (c: Context, next: Next) => {
    const auth = loadAuth(dataDir);
    const ok = !!auth && validToken(auth.secret, getCookie(c, COOKIE));
    if (ok) {
      // Requests that change something must come from this site's own pages.
      const origin = c.req.header("origin");
      if (c.req.method !== "GET" && c.req.method !== "HEAD" && origin && new URL(origin).host !== c.req.header("host"))
        return c.json({ error: "Cross-site request refused." }, 403);
      c.header("X-Robots-Tag", "noindex, nofollow");
      return next();
    }
    if (c.req.path.startsWith("/api/")) return c.json({ error: "Signed out. Reload the page to sign in again.", signedOut: true }, 401);
    return c.redirect("/login", 302);
  });
}
