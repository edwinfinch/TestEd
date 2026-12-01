// Server login: password hashing, signed cookies, guess limits, and the guarded routes.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { checkPassword, installAuth, makeToken, setPassword, Throttle, validToken } from "../server/auth.ts";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "tested-auth-"));
const auth = (d: string) => JSON.parse(fs.readFileSync(path.join(d, "auth.json"), "utf8"));

test("passwords are stored hashed and checked", () => {
  const d = dir();
  assert.throws(() => setPassword(d, "short"));
  setPassword(d, "correct horse battery");
  const a = auth(d);
  assert.ok(!JSON.stringify(a).includes("correct horse"));
  assert.equal(checkPassword(a, "correct horse battery"), true);
  assert.equal(checkPassword(a, "correct horse batterY"), false);
  assert.equal(fs.statSync(path.join(d, "auth.json")).mode & 0o777, 0o600);
});

test("session tokens are signed and expire; a new password invalidates them", () => {
  const d = dir();
  setPassword(d, "correct horse battery");
  const t = makeToken(auth(d).secret, Date.now() + 60_000);
  assert.equal(validToken(auth(d).secret, t), true);
  assert.equal(validToken(auth(d).secret, t.replace(/^\d+/, String(Date.now() + 9e12))), false); // extended expiry, same signature
  assert.equal(validToken(auth(d).secret, makeToken(auth(d).secret, Date.now() - 1)), false);
  assert.equal(validToken(auth(d).secret, "garbage"), false);
  setPassword(d, "another long password");
  assert.equal(validToken(auth(d).secret, t), false);
});

test("guesses are limited per address and overall", () => {
  const th = new Throttle(3, 5, 1000);
  for (let i = 0; i < 3; i++) th.fail("a", 0);
  assert.equal(th.blocked("a", 10), true);
  assert.equal(th.blocked("b", 10), false);
  th.fail("b", 10);
  th.fail("c", 10);
  assert.equal(th.blocked("d", 20), true); // 5 failures overall
  assert.equal(th.blocked("a", 2000), false); // window passed
});

test("routes need a signed-in browser; signing in sets a cookie that works", async () => {
  const d = dir();
  setPassword(d, "correct horse battery");
  const app = new Hono();
  installAuth(app, d);
  app.get("/api/overview", (c) => c.json({ ok: true }));
  app.post("/api/thing", (c) => c.json({ ok: true }));
  app.get("/", (c) => c.text("app"));

  assert.equal((await app.request("/api/overview")).status, 401);
  const home = await app.request("/");
  assert.equal(home.status, 302);
  assert.equal(home.headers.get("location"), "/login");
  assert.match(await (await app.request("/login")).text(), /type="password"/);

  const wrong = await app.request("/login", { method: "POST", body: new URLSearchParams({ password: "nope" }), headers: { "x-real-ip": "1.2.3.4" } });
  assert.equal(wrong.status, 401);
  const right = await app.request("/login", { method: "POST", body: new URLSearchParams({ password: "correct horse battery", remember: "1" }), headers: { "x-real-ip": "1.2.3.4", "x-forwarded-proto": "https" } });
  assert.equal(right.status, 303);
  const cookie = right.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  const jar = cookie.split(";")[0];

  assert.equal((await app.request("/api/overview", { headers: { cookie: jar } })).status, 200);
  assert.equal((await app.request("/", { headers: { cookie: jar } })).status, 200);
  // Changes from another site are refused even with the cookie.
  const xsite = await app.request("http://practice.example.com/api/thing", { method: "POST", headers: { cookie: jar, origin: "https://evil.example", host: "practice.example.com" } });
  assert.equal(xsite.status, 403);
  const same = await app.request("http://practice.example.com/api/thing", { method: "POST", headers: { cookie: jar, origin: "https://practice.example.com", host: "practice.example.com" } });
  assert.equal(same.status, 200);

  const out = await app.request("/logout", { headers: { cookie: jar } });
  assert.match(out.headers.get("set-cookie")!, /Max-Age=0/);
});

test("too many wrong guesses lock the address out for a while", async () => {
  const d = dir();
  setPassword(d, "correct horse battery");
  const app = new Hono();
  installAuth(app, d);
  const guess = (pw: string) => app.request("/login", { method: "POST", body: new URLSearchParams({ password: pw }), headers: { "x-real-ip": "9.9.9.9" } });
  for (let i = 0; i < 5; i++) assert.equal((await guess("wrong")).status, 401);
  assert.equal((await guess("correct horse battery")).status, 429);
});
