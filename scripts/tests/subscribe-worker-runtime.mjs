/** Customer routes through the built Subscribe Worker, with isolated D1 and a Billing binding fixture. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const worker = path.join(root, "crates/subscribe");
const temp = path.join(root, ".temp");
await mkdir(temp, { recursive: true });
const scratch = await mkdtemp(path.join(temp, "subscribe-worker-"));
process.env.TMPDIR = scratch;
const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
const { unstable_splitSqlQuery } = createRequire(import.meta.url)("wrangler");

const origin = "https://subscribe.example.test";
const account = "https://account.example.test";
const continuation = `${account}/subscriptions`;
const billingCalls = [];
const sessionId = "fixture-browser-session";
const sessionHash = createHash("sha256").update(sessionId).digest("base64url");
const csrf = "fixture-csrf";
const id = "abcdefghijklmnopqrstuvwxyzABCD01";
const jar = { Cookie: `__Host-subscribe-session=${sessionId}` };
const attempt = {
  ...jar,
  Origin: origin,
  "Content-Type": "application/json",
  "X-CSRF-Token": csrf,
  "Idempotency-Key": "fixture-attempt-id",
  Authorization: "Bearer browser-supplied",
};

async function billing(req) {
  const url = new URL(req.url);
  const authorization = req.headers.get("Authorization");
  const body = req.method === "GET" ? null : await req.json();
  billingCalls.push({ path: url.pathname, method: req.method, authorization, body });
  assert.equal(authorization, ["/v1/plans", "/v1/applications/plans"].includes(url.pathname)
    ? null : "Bearer fixture-access");
  if (url.pathname === "/v1/plans") return Response.json({ plans: [] });
  if (url.pathname === "/v1/applications/plans") return Response.json({ plan_ids: ["agents-go"] });
  return Response.json({ path: url.pathname, method: req.method }, {
    headers: { "X-Moesegfault-Correlation-Id": "fixture-billing" },
  });
}

async function verify(enabled) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    persist: scratch,
    cf: false,
    workers: [{
      name: "subscribe",
      modulesRoot: worker,
      modules: [
        { type: "ESModule", path: path.join(worker, "build/worker/shim.mjs") },
        { type: "ESModule", path: path.join(worker, "build/index.js") },
        { type: "CompiledWasm", path: path.join(worker, "build/index_bg.wasm") },
      ],
      compatibilityDate: "2026-09-15",
      d1Databases: { SESSIONS: `subscribe-${enabled}` },
      serviceBindings: { BILLING: billing, ASSETS: () => new Response("Customer application shell") },
      bindings: {
        APP_ORIGIN: origin,
        ACCOUNT_ORIGIN: account,
        RETURN_URL_ALLOWLIST: JSON.stringify([continuation]),
        APPLICATIONS_ENABLED: String(enabled),
      },
    }],
  }));
  const call = (route, init) => mf.dispatchFetch(origin + route, { redirect: "manual", ...init });
  const get = route => call(route, { headers: jar });
  const post = (route, body) => call(route, { method: "POST", headers: attempt, body: JSON.stringify(body) });
  async function check(response, status) {
    const body = await response.text();
    assert.equal(response.status, status, body);
    return body;
  }
  async function proxy(response, expected) {
    assert.equal(response.headers.get("X-Moesegfault-Correlation-Id"), "fixture-billing");
    const { path } = JSON.parse(await check(response, 200));
    assert.equal(path, expected);
  }

  try {
    billingCalls.length = 0;
    const db = await mf.getD1Database("SESSIONS", "subscribe");
    const migrations = path.join(root, "migrations/subscribe");
    for (const file of (await readdir(migrations)).filter(file => file.endsWith(".sql")).sort()) {
      const sql = await readFile(path.join(migrations, file), "utf8");
      await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
    }
    await db.prepare("INSERT INTO subscribe_sessions(session_hash,subject,access_token,csrf,expires_at) VALUES (?,?,?,?,?)")
      .bind(sessionHash, "fixture-subject", "fixture-access", csrf, Math.floor(Date.now() / 1000) + 600).run();

    await check(await call("/healthz"), 200);
    assert.equal(await check(await call("/"), 200), "Customer application shell");
    await check(await call("/api/catalog"), 200);
    assert.deepEqual(JSON.parse(await check(await call("/api/applications/plans"), 200)),
      { plan_ids: enabled ? ["agents-go"] : [] });
    const session = JSON.parse(await check(await get(`/api/session?return_to=${encodeURIComponent(continuation)}`), 200));
    assert.deepEqual(session, {
      authenticated: true, csrfToken: csrf, user: { sub: "fixture-subject", name: null }, returnTo: continuation,
    });
    const reconnect = await call("/account?reconnect=1");
    await check(reconnect, 303);
    assert.equal(reconnect.headers.get("Location"), origin + "/auth/login?path=/account&prompt=select_account");
    await proxy(await get("/api/billing"), "/v1/me");
    await proxy(await post("/api/activate", { code: "fixture-legacy-code" }), "/v1/activations");
    await proxy(await get("/api/applications"), "/v1/applications");
    await proxy(await get(`/api/applications/${id}`), `/v1/applications/${id}`);
    await proxy(await post(`/api/applications/${id}/withdraw`, {}), `/v1/applications/${id}/withdraw`);
    await proxy(await get(`/api/amail/authorizations/${id}`), `/v1/authorizations/${id}`);
    const submit = await post("/api/applications", { plan_id: "agents-go" });
    if (enabled) {
      await proxy(submit, "/v1/applications");
    } else {
      assert.equal(JSON.parse(await check(submit, 503)).error_code, "applications_paused");
    }
    assert.equal(billingCalls.filter(call => call.method === "POST" && call.path === "/v1/applications").length,
      enabled ? 1 : 0);

    const callsBeforeRetiredRoutes = billingCalls.length;
    await check(await get("/api/ops/applications"), 404);
    await check(await post(`/api/ops/applications/${id}/approve`, {}), 404);
    await check(await post(`/api/applications/${id}/approve`, {}), 404);
    await check(await call("/auth/login?path=/ops"), 400);
    assert.equal(billingCalls.length, callsBeforeRetiredRoutes);
    await check(await post("/auth/logout", {}), 200);
    assert.deepEqual(JSON.parse(await check(await get("/api/session"), 200)), { authenticated: false });
    console.log(`PASS: Subscribe Worker (${enabled ? "enabled" : "paused"}): customer and legacy routes work; review forwarding is absent.`);
  } finally {
    await mf.dispose();
  }
}

try {
  await verify(true);
  await verify(false);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
