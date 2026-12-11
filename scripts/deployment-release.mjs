#!/usr/bin/env node
/**
 * Deploy an already-verified artifact in dependency order, then run bounded smoke checks.
 * Production requires an explicit target and deployment confirmation; staging remains the default.
 * Usage: npm run deploy:staging; PRODUCTION_DEPLOY_CONFIRM=production-only npm run deploy:production
 */
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = process.argv[2] ?? 'staging';
if (process.argv.length > 3 || !['staging', 'production'].includes(target)) throw new Error('Target must be staging or production.');
if (target === 'production' && process.env.PRODUCTION_DEPLOY_CONFIRM !== 'production-only') throw new Error('Production requires explicit deployment confirmation.');
const suffix = target === 'production' ? '.production' : '';
const serviceNames = target === 'staging' ? ['billing', 'subscribe-ops', 'subscribe'] : ['billing', 'subscribe'];
const fileFor = service => `wrangler.${service === 'subscribe-ops' ? 'subscribe.ops' : service}${suffix}.jsonc`;
for (const path of ['crates/billing/build/worker/shim.mjs', 'crates/subscribe/build/worker/shim.mjs', 'apps/subscribe/dist/index.html']) {
  if (!existsSync(new URL(`../${path}`, import.meta.url))) throw new Error(`Missing verified artifact: ${path}`);
}
const source = readFileSync(new URL('../.temp/release/source-revision.txt', import.meta.url), 'utf8').trim();
if (!/^[a-f0-9]{40}$/.test(source)) throw new Error('Verified artifact source revision is required.');
for (const service of serviceNames) {
  const config = JSON.parse(readFileSync(new URL(`../${fileFor(service)}`, import.meta.url), 'utf8'));
  const name = `moesegfault-${service}${target === 'staging' ? '-staging' : ''}`;
  if (config.name !== name || config.vars.ENVIRONMENT !== target || config.d1_databases[0].database_name !== `moesegfault-${service}-${target}`) throw new Error('Deployment configuration does not match the explicit environment.');
  if (service === 'subscribe-ops' && (config.vars.APP_ROLE !== 'ops' || config.vars.APP_ORIGIN !== 'https://subscribe-ops-staging.moesegfault.dev' || config.vars.CLIENT_ID !== 'subscribe-ops-staging')) throw new Error('Staging Ops configuration does not match the registered client.');
}

/** Execute pinned Wrangler via Node directly; no shell interpolation or local recompilation. */
function wrangler(...args) {
  const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    cwd: root, stdio: 'inherit', timeout: 120_000, env: { ...process.env, WRANGLER_WRITE_LOGS: 'false' },
  });
  if (result.error || result.status !== 0) throw new Error(`Wrangler ${args[0]} failed; later services were not released.`);
}

if (target === 'staging') {
  for (const [service, required] of [
    ['billing', ['ADMIN_EMAIL', 'APPLICATION_MAIL_OUTBOX_KEY', 'OPS_OPERATOR_SUBJECTS']],
    ['subscribe-ops', ['CLIENT_PRIVATE_KEY_JWK']],
  ]) {
    const config = fileFor(service);
    const list = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'secret', 'list', '--config', config], {
      cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, WRANGLER_WRITE_LOGS: 'false' },
    });
    if (list.error || list.status !== 0) throw new Error(`Could not read required secret names for ${service}.`);
    const names = new Set(JSON.parse(list.stdout).map(binding => binding.name));
    const missing = required.filter(name => !names.has(name));
    if (missing.length) throw new Error(`Provision staging ${service} bindings before release: ${missing.join(', ')}.`);
  }
}

for (const service of serviceNames) {
  if (target === 'staging' && service === 'billing') {
    // Names-only readback makes failed migration recovery visible before any new schema writes.
    wrangler('d1', 'execute', 'moesegfault-billing-staging', '--remote', '--config', 'wrangler.billing.jsonc',
      '--command', "SELECT name FROM d1_migrations ORDER BY id; SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'amail_%' ORDER BY name;", '--json');
  }
  wrangler('d1', 'migrations', 'apply', `moesegfault-${service}-${target}`, '--remote', '--config', fileFor(service));
  wrangler('deploy', '--config', fileFor(service), '--tag', source.slice(0, 12), '--message', `Verified source ${source}`);
}
{
  const { verifyCaptureSettings } = await import('./deployment-capture-readback.mjs');
  const capture = await verifyCaptureSettings({account: process.env.CLOUDFLARE_ACCOUNT_ID, token: process.env.CLOUDFLARE_API_TOKEN, target, includeOps: serviceNames.includes('subscribe-ops')});
  for (const result of capture) process.stdout.write(`${target} capture readback: ${JSON.stringify(result)}\n`);
}
process.env.DEPLOYMENT_SMOKE_TARGET = target;
await import('./deployment-smoke.mjs');
