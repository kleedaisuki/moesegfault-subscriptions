/** Verify isolated production state and immutable successful-staging promotion without network calls. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { acceptedArtifact } from '../deployment-accepted-artifact.mjs';
import { applicationModeFor } from '../deployment-application-mode.mjs';
import { validateCatalog } from '../deployment-plans.mjs';

test('production bindings cannot point at staging data, issuer, audience, service, or frame origin', async () => {
  for (const service of ['billing', 'subscribe']) {
    const production = JSON.parse(await readFile(new URL(`../../wrangler.${service}.production.jsonc`, import.meta.url), 'utf8'));
    const staging = JSON.parse(await readFile(new URL(`../../wrangler.${service}.jsonc`, import.meta.url), 'utf8'));
    assert.equal(production.name, `moesegfault-${service}`);
    assert.equal(production.vars.ENVIRONMENT, 'production');
    assert.equal(production.d1_databases[0].database_name, `moesegfault-${service}-production`);
    assert.notEqual(production.d1_databases[0].database_id, staging.d1_databases[0].database_id);
    assert.deepEqual(production.routes, [{ pattern: `${service}.moesegfault.dev`, custom_domain: true }]);
    assert.equal(production.observability.redact_query_string, true);
    assert.equal(production.observability.logs.invocation_logs, false);
    for (const secret of ['BILLING_ADMIN_KEY', 'ADMIN_EMAIL', 'CLIENT_PRIVATE_KEY_JWK']) assert.equal(production.vars[secret], undefined);
    if (service === 'billing') {
      assert.equal(production.vars.IDENTITY_ISSUER, 'https://identity.moesegfault.dev');
      assert.deepEqual(JSON.parse(production.vars.BILLING_AUDIENCES), ['subscribe', 'agents-dashboard', 'magents']);
      const catalog = JSON.parse(await readFile(new URL('../../infra/plans.production.json', import.meta.url), 'utf8'));
      assert.deepEqual(validateCatalog(catalog), JSON.parse(production.vars.PLAN_REGISTRY_JSON));
    } else {
      assert.equal(production.vars.ISSUER, 'https://identity.moesegfault.dev');
      assert.equal(production.vars.CLIENT_ID, 'subscribe');
      assert.equal(production.vars.ACCOUNT_ORIGIN, 'https://account.moesegfault.dev');
      assert.deepEqual(production.services, [{ binding: 'BILLING', service: 'moesegfault-billing' }]);
    }
  }
});

test('production client public registration matches its isolated BFF configuration', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../infra/subscribe-production-client.json', import.meta.url), 'utf8'));
  assert.equal(manifest.client_id, 'subscribe');
  assert.equal(manifest.sector_identifier, 'subscribe.moesegfault.dev');
  assert.deepEqual(manifest.scopes, ['openid', 'profile']);
  assert.equal(manifest.public_jwks[0].kid, 'subscribe-production-20261005');
  assert.deepEqual(manifest.redirect_uris, [{ uri: 'https://subscribe.moesegfault.dev/auth/callback', match_mode: 'exact' }]);
  for (const key of manifest.public_jwks) for (const field of ['d', 'p', 'q', 'dp', 'dq', 'qi']) assert.equal(key[field], undefined);
});

test('production applications use production Decisions and preserve customer and legacy mail contracts', async () => {
  const load = async path => JSON.parse(await readFile(new URL(`../../${path}`, import.meta.url), 'utf8'));
  const billing = await load('wrangler.billing.production.jsonc');
  const subscribe = await load('wrangler.subscribe.production.jsonc');
  const plans = JSON.parse(billing.vars.PLAN_REGISTRY_JSON);
  assert.equal(subscribe.vars.APPLICATIONS_ENABLED, 'true');
  assert.equal(billing.vars.APPLICATION_SUBMISSIONS_ENABLED, 'true');
  assert.equal(billing.vars.SUBSCRIBE_CLIENT_ID, subscribe.vars.CLIENT_ID);
  assert.deepEqual(JSON.parse(billing.vars.REQUESTABLE_PLAN_IDS), plans.filter(plan => plan.active && plan.id !== 'amail-free').map(plan => plan.id));
  assert.equal(billing.main, './crates/billing/entry.mjs');
  assert.deepEqual(billing.services, [
    { binding: 'NOTIFICATIONS', service: 'moesegfault-notifications', entrypoint: 'NotificationsApi' },
    { binding: 'DECISIONS', service: 'moesegfault-decisions', entrypoint: 'DecisionsApi' },
  ]);
  assert.deepEqual(billing.send_email, [{ name: 'EMAIL', allowed_sender_addresses: ['subscribe@moesegfault.dev'] }]);
  assert.equal(billing.vars.EMAIL_FROM_ADDRESS, 'subscribe@moesegfault.dev');
  assert.deepEqual(billing.triggers.crons, ['* * * * *']);
  for (const name of ['APPLICATION_MAIL_OUTBOX_KEY', 'OPS_APP_ORIGIN', 'OPS_CLIENT_ID']) assert.equal(billing.vars[name], undefined);
  await assert.rejects(load('wrangler.subscribe.ops.production.jsonc'), { code: 'ENOENT' });
});

test('each realm can wire Decisions with both customer application entry points paused', async () => {
  const [workflow, release, smoke] = await Promise.all([
    readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'),
    readFile(new URL('../deployment-release.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../deployment-smoke.mjs', import.meta.url), 'utf8'),
  ]);
  assert.match(workflow, /staging_application_mode:[\s\S]+options: \[enabled, paused\]/);
  assert.match(workflow, /production_application_mode:[\s\S]+options: \[enabled, paused\]/);
  assert.ok(workflow.includes("STAGING_APPLICATION_MODE: \${{ inputs.staging_application_mode || 'enabled' }}"));
  assert.ok(workflow.includes("PRODUCTION_APPLICATION_MODE: \${{ inputs.production_application_mode || 'enabled' }}"));
  assert.equal(applicationModeFor('production', { STAGING_APPLICATION_MODE: 'paused' }), 'enabled');
  assert.equal(applicationModeFor('staging', { STAGING_APPLICATION_MODE: 'paused' }), 'paused');
  assert.equal(applicationModeFor('production', { PRODUCTION_APPLICATION_MODE: 'paused' }), 'paused');
  assert.equal(applicationModeFor('staging', { PRODUCTION_APPLICATION_MODE: 'paused' }), 'enabled');
  assert.throws(() => applicationModeFor('staging', { STAGING_APPLICATION_MODE: 'unknown' }), /STAGING_APPLICATION_MODE/);
  assert.match(release, /const serviceNames = \['billing', 'subscribe'\]/);
  assert.match(release, /'paused' && service === 'billing'\) overrides\.push\('--var', 'APPLICATION_SUBMISSIONS_ENABLED:false'\)/);
  assert.match(release, /'paused' && service === 'subscribe'\) overrides\.push\('--var', 'APPLICATIONS_ENABLED:false'\)/);
  assert.match(smoke, /'Paused Subscribe keeps the legacy homepage'/);
  assert.match(smoke, /'Paused Billing keeps direct application intake closed'/);
});

test('promotion only accepts artifacts that package the private Billing entrypoint before deploying or provisioning secrets', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(workflow, /tar -czf [^\n]+ crates\/billing\/entry\.mjs/);
  const production = workflow.slice(workflow.indexOf('  production:\n'));
  const staging = workflow.slice(workflow.indexOf('  staging:\n'), workflow.indexOf('  capture_readback:\n'));
  for (const [phase, deploy] of [[staging, 'npm run deploy:staging'], [production, 'Provision independent production amail service capability']]) {
    const memberCheck = phase.indexOf("tar -tzf .temp/release/staging.tar.gz | grep -Fx 'crates/billing/entry.mjs'");
    assert.ok(memberCheck > phase.indexOf('sha256sum -c staging.tar.gz.sha256'));
    assert.ok(memberCheck < phase.indexOf(deploy));
  }
});

test('promotion rejects unrelated, failed, expired, and never-deployed staging artifacts', () => {
  const source = 'a'.repeat(40);
  const repository = 'kleedaisuki/moesegfault-subscriptions';
  const run = { repository: { full_name: repository }, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', head_sha: source };
  const jobs = [{ name: 'Deploy staging', conclusion: 'success' }];
  const artifacts = [{ name: `staging-${source}`, expired: false }];
  assert.deepEqual(acceptedArtifact(run, jobs, artifacts, repository), { source, name: `staging-${source}` });
  assert.throws(() => acceptedArtifact({ ...run, conclusion: 'failure' }, jobs, artifacts, repository));
  assert.throws(() => acceptedArtifact(run, [], artifacts, repository));
  assert.throws(() => acceptedArtifact(run, jobs, [{ ...artifacts[0], expired: true }], repository));
  assert.throws(() => acceptedArtifact(run, jobs, artifacts, 'unrelated/repository'));
});

test('Agents production catalog is activation-only with exact grant entitlements', async () => {
  const production = JSON.parse(await readFile(new URL('../../wrangler.billing.production.jsonc', import.meta.url), 'utf8'));
  const plans = JSON.parse(production.vars.PLAN_REGISTRY_JSON).filter(plan => plan.product_id === 'agents');
  assert.deepEqual(plans.map(plan => plan.id), ['agents-go', 'agents-plus', 'agents-pro']);
  for (const [index, tier] of ['go', 'plus', 'pro'].entries()) {
    const plan = plans[index];
    assert.equal(plan.active, true);
    assert.equal(plan.duration_days, 30);
    assert.deepEqual(plan.entitlements, ['agents.access', `agents.tier.${tier}`]);
    assert.match(plan.description.en, /No automatic charge or renewal/);
    assert.match(plan.description.en, /not a payment receipt/);
    assert.doesNotMatch(plan.description.en, /synthetic|staging/);
  }
});

test('catalog rejects aggregate UTF-8 overflow before Worker deployment', async () => {
  const plans = JSON.parse(await readFile(new URL('../../infra/plans.production.json', import.meta.url), 'utf8'));
  assert.ok(Buffer.byteLength(JSON.stringify(plans), 'utf8') <= 5120);
  const oversized = structuredClone(plans);
  oversized[0].description.en = '界'.repeat(512);
  assert.ok(Buffer.byteLength(oversized[0].description.en, 'utf8') <= 2048);
  assert.throws(() => validateCatalog(oversized), /5120-byte/);
});
