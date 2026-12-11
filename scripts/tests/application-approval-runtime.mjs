/** Run after `worker-build --release` in crates/billing. All identities and mail are local fixtures. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const temp = path.join(root, ".temp");
const billing = path.join(root, "crates/billing");
await mkdir(temp, { recursive: true });
const scratch = await mkdtemp(path.join(temp, "application-approval-"));
process.env.TMPDIR = scratch;

const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
const { unstable_splitSqlQuery } = createRequire(import.meta.url)("wrangler");
const issuer = "https://identity.example.test";
const customerClient = "subscribe-test";
const catalog = JSON.parse(await readFile(path.join(root, "infra/plans.staging.json"), "utf8"));
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = { ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "application-fixture", use: "sig" };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("base64url");
const now = () => Math.floor(Date.now() / 1000);

function token(subject, audience) {
  const iat = now();
  const claims = { iss: issuer, sub: subject, aud: audience, iat, exp: iat + 120, token_use: "access", client_id: audience, scope: "openid" };
  const encoded = `${encode({ alg: "RS256", typ: "JWT", kid: key.kid })}.${encode(claims)}`;
  return `${encoded}.${sign("RSA-SHA256", Buffer.from(encoded), privateKey).toString("base64url")}`;
}

const sent = new Map();
const decisionId = randomUUID();
const callbackPath = "/v1/subscription-application-decisions";
const mf = new Miniflare(convertV4MiniflareOptions({
  persist: scratch,
  cf: false,
  workers: [
    {
      name: "billing", modulesRoot: billing, modules: [
        { type: "ESModule", path: path.join(billing, "entry.mjs") },
        { type: "ESModule", path: path.join(billing, "build/worker/shim.mjs") },
        { type: "ESModule", path: path.join(billing, "build/index.js") },
        { type: "CompiledWasm", path: path.join(billing, "build/index_bg.wasm") },
      ],
      compatibilityDate: "2026-09-15", d1Databases: { BILLING_DB: "billing" }, outboundService: "identity",
      bindings: {
        IDENTITY_ISSUER: issuer,
        BILLING_AUDIENCES: JSON.stringify([customerClient]),
        SUBSCRIBE_CLIENT_ID: customerClient,
        PLAN_REGISTRY_JSON: JSON.stringify(catalog),
        REQUESTABLE_PLAN_IDS: '["agents-go","agents-plus"]',
        ADMIN_EMAIL: "reviewer@example.invalid",
        APPLICATION_MAIL_OUTBOX_KEY: Buffer.alloc(32, 7).toString("base64url"),
      },
      serviceBindings: { DECISIONS: { name: "decisions", entrypoint: "DecisionsApi" } },
    },
    {
      name: "identity", modules: true, compatibilityDate: "2026-09-15",
      script: `export default { fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/.well-known/openid-configuration') return Response.json(${JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` })});
        if (path === '/jwks') return Response.json(${JSON.stringify({ keys: [key] })});
        return new Response(null, {status: 404});
      } };`,
    },
    {
      name: "decisions", modules: true, compatibilityDate: "2026-09-15",
      serviceBindings: { SUBSCRIBE_CALLBACK: { name: "billing", entrypoint: "SubscriptionDecisions" }, CAPTURE: async request => {
        assert.equal(new URL(request.url).pathname, "/v1/decisions");
        const intent = request.headers.get("Idempotency-Key");
        const payload = await request.json();
        const prior = sent.get(intent);
        if (prior) assert.deepEqual(payload, prior);
        sent.set(intent, payload);
        return Response.json({ decision_id: decisionId, state: "pending", url: "https://decisions.example.test/d/fixture", expires_at: payload.expires_at ?? now() + 604800 }, { status: 202 });
      } },
      script: `import { WorkerEntrypoint } from 'cloudflare:workers';
        export class DecisionsApi extends WorkerEntrypoint { fetch(req) {return this.env.CAPTURE.fetch(req);} }
        export default { fetch(req, env) { return env.SUBSCRIBE_CALLBACK.fetch(req); } };`,
    },
  ],
}));

const bearer = jwt => ({ Authorization: `Bearer ${jwt}` });
const customer = bearer(token("fixture-customer", customerClient));
const stranger = bearer(token("fixture-stranger", customerClient));

async function call(route, { method = "GET", headers = {}, body } = {}, expected = 200) {
  const response = await mf.dispatchFetch(`https://billing.test${route}`, {
    method,
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(result)}`);
  return result;
}

try {
  const db = await mf.getD1Database("BILLING_DB", "billing");
  const migrations = path.join(root, "migrations/billing");
  for (const file of (await readdir(migrations)).filter(file => file.endsWith(".sql")).sort()) {
    const sql = await readFile(path.join(migrations, file), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }

  assert.deepEqual((await call("/v1/applications/plans")).plan_ids.toSorted(), ["agents-go", "agents-plus"]);
  const create = { method: "POST", headers: { ...customer, "Idempotency-Key": randomUUID() }, body: { plan_id: "agents-go" } };
  const { application } = await call("/v1/applications", create);
  assert.equal(application.status, "pending");
  assert.equal((await call("/v1/applications", create)).application.id, application.id);
  assert.deepEqual((await call("/v1/me", { headers: customer })).subscriptions, []);
  assert.equal((await call(`/v1/applications/${application.id}`, { headers: stranger }, 404)).error_code, "application_not_found");

  for (let attempt = 0; attempt < 40; ++attempt) {
    const receipt = await db.prepare("SELECT decision_id FROM application_notification_outbox WHERE application_id=?").bind(application.id).first();
    if (receipt?.decision_id === decisionId) break;
    if (attempt === 39) assert.fail("Decisions handoff receipt did not commit");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(sent.size, 1);
  const message = [...sent.values()][0];
  assert.equal(message.to, "reviewer@example.invalid");
  assert.equal(message.service, "subscribe");
  assert.deepEqual(message.callback, { binding: "SUBSCRIBE_CALLBACK", path: callbackPath });
  assert.deepEqual(message.context, { request_id: application.id });

  const event = {
    event_id: randomUUID(), decision_id: decisionId, service: "subscribe", type: "decision.submitted",
    submitted_at: now(), response: { choice: "approve", fields: {} }, context: message.context,
  };
  const headers = { "Idempotency-Key": event.event_id, "X-Moesegfault-Event-Id": event.event_id,
    "X-Moesegfault-Correlation-Id": decisionId, "Content-Type": "application/json" };
  await call(callbackPath, { method: "POST", headers: { ...headers, __SUBSCRIPTION_DECISIONS_CALLBACK: "1" }, body: event }, 404);
  await call("/v1/ops/applications", { headers: customer }, 404);
  const decisions = await mf.getWorker("decisions");
  const invoke = async payload => decisions.fetch(`https://callback.internal${callbackPath}`, {
    method: "POST", headers: { ...headers, "X-Moesegfault-Correlation-Id": payload.decision_id }, body: JSON.stringify(payload),
  });
  const mismatch = await invoke({ ...event, decision_id: randomUUID() });
  assert.equal(mismatch.ok, false);
  assert.deepEqual((await call("/v1/me", { headers: customer })).subscriptions, []);
  const approvals = await Promise.all([invoke(event), invoke(event)]);
  for (const response of approvals) assert.ok(response.ok, `Private callback failed (${response.status}): ${await response.text()}`);
  const approved = (await call(`/v1/applications/${application.id}`, { headers: customer })).application;
  const grant = approved.grant;
  assert.equal(grant.current_period_end - grant.current_period_start, 30 * 86400);
  assert.equal(grant.activation_source, "activation_code");
  assert.equal(approved.status, "approved");

  const code = "ordinary-legacy-activation-code-1";
  const time = now();
  await db.prepare("INSERT INTO activation_codes VALUES (?,'agents-go','agents',86400,'[]',?,?)").bind(digest(code),time,time + 3600).run();
  const legacy = { method: "POST", headers: { ...customer, "Idempotency-Key": randomUUID() }, body: { code } };
  const legacyResult = await call("/v1/activations", legacy);
  assert.equal(legacyResult.subscription.id, grant.id);
  assert.equal(legacyResult.subscription.current_period_start, grant.current_period_start);
  assert.equal(legacyResult.subscription.current_period_end, grant.current_period_end + 86400);
  assert.equal((await call("/v1/activations", legacy)).replayed, true);
  assert.deepEqual((await call(`/v1/applications/${application.id}`, { headers: customer })).application.grant, grant);
  console.log("PASS: customer application → Decisions invite → private callback → one committed v1 grant; legacy renewal compatible.");
} finally {
  await mf.dispose();
}
