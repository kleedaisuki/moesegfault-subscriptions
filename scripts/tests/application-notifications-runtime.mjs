/** Run after `worker-build --release` in crates/billing; all transports are fixtures. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const billing = path.join(root, "crates/billing/build");
const temp = path.join(root, ".temp");
await mkdir(temp, { recursive: true });
const scratch = await mkdtemp(path.join(temp, "application-notification-"));
process.env.TMPDIR = scratch;

const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
const { unstable_splitSqlQuery } = createRequire(import.meta.url)("wrangler");
const work = await readdir(billing);
for (const name of work.filter(name => /\.(m?js|wasm)$/.test(name))) {
  await writeFile(path.join(scratch, name), await readFile(path.join(billing, name)));
}
const wrapper = path.join(scratch, "application-notifications-fixture.mjs");
await writeFile(wrapper, `
import Billing from "./index.js";
export default class BillingFixture extends Billing {
  async fetch() {
    await this.scheduled({ cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} });
    return new Response("drained");
  }
}
`);

const id = "app_0123456789abcdefghijklmnopqr";
const withdrawnId = "app_0123456789abcdefghijklmnopqs";
const decisionId = "a0cb0079-6d10-4da0-8d0b-a0590d32843c";
const firstRecipient = "configured-first@example.invalid";
const captured = [];
const downstream = new Map();
const receive = async request => {
  assert.equal(new URL(request.url).href, "https://decisions.internal/v1/decisions");
  const key = request.headers.get("idempotency-key");
  const text = await request.text();
  captured.push({ key, text, correlation: request.headers.get("x-moesegfault-correlation-id") });
  if (!downstream.has(key)) {
    downstream.set(key, text);
    // The provider accepted the intent, but its acknowledgement was lost.
    return new Response(null, { status: 503 });
  }
  assert.equal(text, downstream.get(key), "Retry must recover the immutable decision envelope");
  return Response.json({ decision_id: decisionId, state: "pending", expires_at: JSON.parse(text).expires_at,
    url: "https://decisions.example/d/provider-owned-bearer" }, { status: 202 });
};

function runtimeOptions(recipient) {
  return convertV4MiniflareOptions({
    persist: scratch,
    cf: false,
    workers: [
      {
        name: "billing", compatibilityDate: "2026-09-15", modulesRoot: scratch,
        modules: [
          { type: "ESModule", path: wrapper },
          { type: "ESModule", path: path.join(scratch, "index.js") },
          { type: "CompiledWasm", path: path.join(scratch, "index_bg.wasm") },
        ],
        d1Databases: { BILLING_DB: "billing" },
        bindings: {
          ADMIN_EMAIL: recipient,
          APPLICATION_MAIL_OUTBOX_KEY: Buffer.alloc(32, 7).toString("base64url"),
        },
        serviceBindings: { DECISIONS: { name: "decisions", entrypoint: "DecisionsApi" } },
      },
      {
        name: "decisions", modules: true, compatibilityDate: "2026-09-15",
        serviceBindings: { CAPTURE: receive },
        script: `import { WorkerEntrypoint } from "cloudflare:workers";
export class DecisionsApi extends WorkerEntrypoint { fetch(request) { return this.env.CAPTURE.fetch(request); } }
export default { fetch() { return new Response(null, { status: 404 }); } };`,
      },
    ],
  });
}

const mf = new Miniflare(runtimeOptions(firstRecipient));
const drain = async () => {
  const response = await mf.dispatchFetch("https://billing.test/drain");
  assert.equal(response.status, 200, await response.text());
};
const row = db => db.prepare("SELECT state,payload,attempt_count,message_id,decision_id,decision_expires_at,last_error_code FROM application_notification_outbox WHERE application_id=?").bind(id).first();

try {
  let db = await mf.getD1Database("BILLING_DB", "billing");
  const migrations = path.join(root, "migrations/billing");
  for (const file of (await readdir(migrations)).filter(file => file.endsWith(".sql")).sort()) {
    if (file.startsWith("0008_")) {
      await db.batch([
        db.prepare("INSERT INTO billing_accounts (id,issuer,subject,created_at,updated_at) VALUES ('fixture','https://identity.test','fixture',unixepoch(),unixepoch())"),
        db.prepare("INSERT INTO subscription_applications (id,account_id,product_id,plan_id,plan_label,duration_days,entitlements_json,terms_digest,status,created_at,updated_at) VALUES (?1,'fixture','agents','agents-go','Agents Go',30,'[]','fixture-digest',?2,unixepoch()-1296000,unixepoch()-1296000)").bind(id, "pending"),
        db.prepare("INSERT INTO subscription_applications (id,account_id,product_id,plan_id,plan_label,duration_days,entitlements_json,terms_digest,status,created_at,updated_at) VALUES (?1,'fixture','agents','agents-go','Agents Go',30,'[]','fixture-digest',?2,unixepoch()-1296000,unixepoch()-1296000)").bind(withdrawnId, "withdrawn"),
        db.prepare("UPDATE application_notification_outbox SET state='accepted',attempt_count=1,message_id='legacy:' || application_id"),
      ]);
    }
    const sql = await readFile(path.join(migrations, file), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  const { submitted_at, queued_at } = await db.prepare("SELECT a.created_at AS submitted_at,o.created_at AS queued_at FROM subscription_applications a JOIN application_notification_outbox o ON o.application_id=a.id WHERE a.id=?").bind(id).first();
  assert.ok(queued_at - submitted_at >= 15 * 86400);
  assert.deepEqual(await db.prepare("SELECT state,attempt_count,message_id,decision_id,decision_expires_at FROM application_notification_outbox WHERE application_id=?").bind(withdrawnId).first(), {
    state: "accepted", attempt_count: 1, message_id: `legacy:${withdrawnId}`, decision_id: null, decision_expires_at: null,
  });

  await Promise.all([drain(), drain()]);
  const retry = await row(db);
  assert.equal(retry.state, "queued");
  assert.equal(retry.attempt_count, 1);
  assert.equal(retry.last_error_code, "decisions_unavailable");
  assert.match(retry.payload, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(!retry.payload.includes(firstRecipient));
  assert.equal(captured.length, 1);

  const decision = JSON.parse(captured[0].text);
  assert.equal(decision.to, firstRecipient);
  assert.equal(decision.sender, "subscribe");
  assert.equal(decision.service, "subscribe");
  assert.deepEqual(decision.context, { request_id: id });
  assert.deepEqual(decision.callback, { binding: "SUBSCRIBE_CALLBACK", path: "/v1/subscription-application-decisions" });
  assert.deepEqual(decision.choices.map(({ value }) => value), ["approve", "deny"]);
  assert.equal(decision.fields[0].name, "note");
  assert.equal(decision.action, undefined);
  assert.ok(decision.body.includes(new Date(submitted_at * 1000).toISOString()));
  assert.equal(decision.expires_at, queued_at + 7 * 86400);
  assert.equal(captured[0].key, `subscribe:application:${id}:decision`);
  assert.equal(captured[0].correlation, id);

  // Restart with a new configured recipient while an ambiguous original send remains pending.
  await mf.setOptions(runtimeOptions("configured-after-restart@example.invalid"));
  db = await mf.getD1Database("BILLING_DB", "billing");
  await db.prepare("UPDATE application_notification_outbox SET next_attempt_at=0 WHERE application_id=?").bind(id).run();
  await drain();
  assert.deepEqual(await row(db), { state: "accepted", payload: null, attempt_count: 2, message_id: `legacy:${id}`,
    decision_id: decisionId, decision_expires_at: decision.expires_at, last_error_code: null });
  assert.equal(captured.length, 2);
  assert.equal(downstream.size, 1);
  assert.deepEqual(captured[0], captured[1]);
  console.log("PASS: Migration re-invites only pending requests, and Decisions handoff preserves one invite across an ambiguous acknowledgement and recipient change.");
} finally {
  await mf.dispose();
}
