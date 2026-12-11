/** Run after `worker-build --release` in crates/billing. All identities and mail are local fixtures. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const temp = path.join(root, ".temp");
const billing = path.join(root, "crates/billing/build");
await mkdir(temp, { recursive: true });
const scratch = await mkdtemp(path.join(temp, "application-approval-"));
process.env.TMPDIR = scratch;

const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
const { unstable_splitSqlQuery } = createRequire(import.meta.url)("wrangler");
const issuer = "https://identity.example.test";
const customerClient = "subscribe-test";
const opsClient = "subscribe-ops-test";
const catalog = JSON.parse(await readFile(path.join(root, "infra/plans.staging.json"), "utf8"));
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = { ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "application-fixture", use: "sig" };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("base64url");
const now = () => Math.floor(Date.now() / 1000);

function token(subject, audience, use = "access", acr = "urn:moesegfault:acr:passkey-uv") {
  const iat = now();
  const claims = { iss: issuer, sub: subject, aud: audience, iat, exp: iat + 120, token_use: use };
  Object.assign(claims, use === "access" ? { client_id: audience, scope: "openid" } : {
    nonce: "fixture-browser-transaction-nonce", auth_time: iat, acr,
  });
  const encoded = `${encode({ alg: "RS256", typ: "JWT", kid: key.kid })}.${encode(claims)}`;
  return `${encoded}.${sign("RSA-SHA256", Buffer.from(encoded), privateKey).toString("base64url")}`;
}

const sent = new Map();
const mf = new Miniflare(convertV4MiniflareOptions({
  persist: scratch,
  cf: false,
  workers: [
    {
      name: "billing", modulesRoot: billing, modules: [
        { type: "ESModule", path: path.join(billing, "index.js") },
        { type: "CompiledWasm", path: path.join(billing, "index_bg.wasm") },
      ],
      compatibilityDate: "2026-09-15", d1Databases: { BILLING_DB: "billing" }, outboundService: "identity",
      bindings: {
        IDENTITY_ISSUER: issuer,
        BILLING_AUDIENCES: JSON.stringify([customerClient]),
        SUBSCRIBE_CLIENT_ID: customerClient,
        OPS_CLIENT_ID: opsClient,
        OPS_OPERATOR_SUBJECTS: '["fixture-operator"]',
        PLAN_REGISTRY_JSON: JSON.stringify(catalog),
        REQUESTABLE_PLAN_IDS: '["agents-go","agents-plus"]',
        ADMIN_EMAIL: "reviewer@example.invalid",
        OPS_APP_ORIGIN: "https://subscribe-ops.example.test",
        APPLICATION_MAIL_OUTBOX_KEY: Buffer.alloc(32, 7).toString("base64url"),
      },
      serviceBindings: { NOTIFICATIONS: { name: "notifications", entrypoint: "NotificationsApi" } },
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
      name: "notifications", modules: true, compatibilityDate: "2026-09-15",
      serviceBindings: { CAPTURE: async request => {
        assert.equal(new URL(request.url).pathname, "/v1/messages");
        const intent = request.headers.get("Idempotency-Key");
        const payload = await request.json();
        const prior = sent.get(intent);
        if (prior) assert.deepEqual(payload, prior);
        sent.set(intent, payload);
        return Response.json({ message_id: "8c52fe07-b756-4be7-9e35-f72e0e098b96", state: "queued" }, { status: 202 });
      } },
      script: `import { WorkerEntrypoint } from 'cloudflare:workers';
        export class NotificationsApi extends WorkerEntrypoint { fetch(req) {return this.env.CAPTURE.fetch(req);} }
        export default { fetch() { return new Response(null,{status:404}); } };`,
    },
  ],
}));

const bearer = jwt => ({ Authorization: `Bearer ${jwt}` });
const customer = bearer(token("fixture-customer", customerClient));
const stranger = bearer(token("fixture-stranger", customerClient));
const operator = bearer(token("fixture-operator", opsClient));
const assurance = token("fixture-operator", opsClient, "id");
const ops = { ...operator, "X-Subscribe-Ops-Assurance": assurance };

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

  const review = `/v1/ops/applications/${application.id}`;
  await call(review, { headers: { ...customer, "X-Subscribe-Ops-Assurance": assurance } }, 401);
  assert.equal((await call(review, { headers: operator }, 403)).error_code, "operator_assurance_required");
  assert.equal((await call(review, { headers: { ...bearer(token("outsider", opsClient)), "X-Subscribe-Ops-Assurance": assurance } }, 403)).error_code, "operator_required");
  const queued = await call("/v1/ops/applications", { headers: ops });
  assert.equal(queued.applications[0].id, application.id);
  const { expected_version } = (await call(review, { headers: ops })).application.review;
  const approve = { method: "POST", headers: ops, body: { expected_version } };
  const approvals = await Promise.all([call(`${review}/approve`, approve), call(`${review}/approve`, approve)]);
  assert.deepEqual(approvals[0].application.grant, approvals[1].application.grant);
  const grant = approvals[0].application.grant;
  assert.equal(grant.current_period_end - grant.current_period_start, 30 * 86400);
  assert.equal(grant.activation_source, "activation_code");
  assert.equal((await call(`/v1/applications/${application.id}`, { headers: customer })).application.status, "approved");

  const code = "ordinary-legacy-activation-code-1";
  const time = now();
  await db.prepare("INSERT INTO activation_codes VALUES (?,'agents-go','agents',86400,'[]',?,?)").bind(digest(code),time,time + 3600).run();
  const legacy = { method: "POST", headers: { ...customer, "Idempotency-Key": randomUUID() }, body: { code } };
  const legacyResult = await call("/v1/activations", legacy);
  assert.equal(legacyResult.subscription.id, grant.id);
  assert.equal(legacyResult.subscription.current_period_start, grant.current_period_start);
  assert.equal(legacyResult.subscription.current_period_end, grant.current_period_end + 86400);
  assert.equal((await call("/v1/activations", legacy)).replayed, true);
  assert.deepEqual((await call(review, { headers: ops })).application.grant, grant);

  for (let attempt = 0; attempt < 20 && !sent.size; ++attempt) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(sent.size, 1);
  assert.equal(sent.get(`subscribe:application:${application.id}:review`).action.url, `https://subscribe-ops.example.test/applications/${application.id}`);
  console.log("PASS: signed customer application → authenticated Ops review → one committed v1 grant; Notifications link and legacy renewal compatible.");
} finally {
  await mf.dispose();
}
