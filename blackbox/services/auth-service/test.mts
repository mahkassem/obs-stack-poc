// Smoke check for auth: register/login/me against the running stack.
// Run the stack first, then: npx tsx test.mts   (or: node test.mts on Node >= 22.18)
import assert from "node:assert/strict";

const BASE = process.env.BASE_URL || "http://localhost:8080/api";
const email = `auth-smoke-${Date.now()}@test.dev`;
const password = "pw123456";

async function call(path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, init);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const json = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const reg = await call("/auth/register", json({ email, password }));
assert.equal(reg.status, 201, "register returns 201");
assert.ok(reg.body.token, "register returns a token");

const dupe = await call("/auth/register", json({ email, password }));
assert.equal(dupe.status, 409, "duplicate email returns 409");

const badLogin = await call("/auth/login", json({ email, password: "wrong" }));
assert.equal(badLogin.status, 401, "wrong password returns 401");

const login = await call("/auth/login", json({ email, password }));
assert.equal(login.status, 200, "login returns 200");
assert.ok(login.body.token, "login returns a token");

const me = await call("/auth/me", {
  headers: { authorization: `Bearer ${login.body.token}` },
});
assert.equal(me.status, 200, "me returns 200");
assert.equal(me.body.user.email, email, "me returns the logged-in user");

const noAuth = await call("/auth/me");
assert.equal(noAuth.status, 401, "me without token returns 401");

console.log("auth smoke: all checks passed");
