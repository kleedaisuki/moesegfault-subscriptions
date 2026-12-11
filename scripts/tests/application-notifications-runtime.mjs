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

const fixtureOrigin = "https://subscribe-ops-staging.example.invalid";
const id = "app-fixture-id";
const messageId = "a0cb0079-6d10-4da0-8d0b-a0590d32843c";
const firstRecipient = "configured-first@example.invalid";
const captured = [];
const downstream = new Map();
const receive = async request => {
  assert.equal(new URL(request.url).pathname, "/v1/messages");
  const key = request.headers.get("idempotency-key");
  const text = await request.text();
  captured.push({ key, text, correlation: request.headers.get("x-moesegfault-correlation-id") });
  if (!downstream.has(key)) {
    downstream.set(key, text);
    // The provider accepted the intent, but its acknowledgement was lost.
    return new Response(null, { status: 503 });
  }
  assert.equal(text, downstream.get(key), "Retry must recover the immutable email envelope");
  return Response.json({ message_id: messageId, state: "queued" }, { status: 202 });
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
          OPS_APP_ORIGIN: fixtureOrigin,
          ADMIN_EMAIL: recipient,
          APPLICATION_MAIL_OUTBOX_KEY: Buffer.alloc(32, 7).toString("base64url"),
        },
        serviceBindings: { NOTIFICATIONS: { name: "notifications", entrypoint: "NotificationsApi" } },
      },
      {
        name: "notifications", modules: true, compatibilityDate: "2026-09-15",
        serviceBindings: { CAPTURE: receive },
        script: `import { WorkerEntrypoint } from "cloudflare:workers";
export class NotificationsApi extends WorkerEntrypoint { fetch(request) { return this.env.CAPTURE.fetch(request); } }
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
const row = db => db.prepare("SELECT state,payload,attempt_count,message_id,last_error_code FROM application_notification_outbox WHERE application_id=?").bind(id).first();

try {
  let db = await mf.getD1Database("BILLING_DB", "billing");
  const migrations = path.join(root, "migrations/billing");
  for (const file of (await readdir(migrations)).filter(file => file.endsWith(".sql")).sort()) {
    const sql = await readFile(path.join(migrations, file), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  await db.batch([
    db.prepare("INSERT INTO billing_accounts (id,issuer,subject,created_at,updated_at) VALUES ('fixture','https://identity.test','fixture',unixepoch(),unixepoch())"),
    db.prepare("INSERT INTO subscription_applications (id,account_id,product_id,plan_id,plan_label,duration_days,entitlements_json,terms_digest,created_at,updated_at) VALUES (?,'fixture','agents','agents-go','Agents Go',30,'[]','fixture-digest',unixepoch(),unixepoch())").bind(id),
  ]);

  await Promise.all([drain(), drain()]);
  const retry = await row(db);
  assert.equal(retry.state, "queued");
  assert.equal(retry.attempt_count, 1);
  assert.equal(retry.last_error_code, "notifications_unavailable");
  assert.match(retry.payload, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(!retry.payload.includes(firstRecipient));
  assert.equal(captured.length, 1);

  const message = JSON.parse(captured[0].text);
  assert.equal(message.template, "notification");
  assert.equal(message.to, firstRecipient);
  assert.equal(message.sender, "subscribe");
  assert.equal(message.action.url, `${fixtureOrigin}/applications/${id}`);
  assert.equal(captured[0].key, `subscribe:application:${id}:review`);
  assert.equal(captured[0].correlation, id);

  // Restart with a new configured recipient while an ambiguous original send remains pending.
  await mf.setOptions(runtimeOptions("configured-after-restart@example.invalid"));
  db = await mf.getD1Database("BILLING_DB", "billing");
  await db.prepare("UPDATE application_notification_outbox SET next_attempt_at=0 WHERE application_id=?").bind(id).run();
  await drain();
  assert.deepEqual(await row(db), { state: "accepted", payload: null, attempt_count: 2, message_id: messageId, last_error_code: null });
  assert.equal(captured.length, 2);
  assert.equal(downstream.size, 1);
  assert.deepEqual(captured[0], captured[1]);
  console.log("PASS: application mail uses a named private entrypoint and one durable intent across an ambiguous acknowledgement and recipient change.");
} finally {
  await mf.dispose();
}
