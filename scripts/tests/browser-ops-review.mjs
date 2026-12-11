/** Browser contract for the compiled Ops UI against an isolated, synthetic BFF. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const module = process.env.PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(module) ? pathToFileURL(module).href : module);
const dist = resolve(process.env.SUBSCRIBE_UI_DIST ?? 'apps/subscribe/dist');
const id = 'a'.repeat(32);
const nextId = 'b'.repeat(32);
const detail = `/applications/${id}`;
const api = '/api/ops/applications';
const csrf = 'fixture-csrf';
const getApplication = applicationId => ({
  id: applicationId, account_id: 'fixture-account', product_id: 'agents', plan_id: 'agents-go',
  plan_label: 'Agents Go', status: 'pending', created_at: 1700000000, updated_at: 1700000000,
  duration_days: 30, review: { expected_version: 'first', proposed_period_end: 1702592000 },
  notification: { state: 'accepted', attempt_count: 1, message_id: 'fixture-review-email' },
});
const applications = new Map([[id, getApplication(id)], [nextId, getApplication(nextId)]]);
const actions = [];
let operator = false;
let denied = false;
let expired = false;
let scans = 0;
const fixture = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (code, value) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (url.pathname === '/api/session') return json(200, {
    ops: true, environment: 'staging', authenticated: operator, csrfToken: operator ? csrf : undefined,
  });
  if (url.pathname === '/auth/login') {
    const path = url.searchParams.get('path');
    assert([detail, `/applications/${nextId}`].includes(path));
    operator = true; expired = false;
    res.writeHead(303, { Location: path }); return res.end();
  }
  if (url.pathname.startsWith(api)) {
    if (!operator || expired) return json(401, { error_code: 'session_expired' });
    if (denied) return json(403, { error_code: 'operator_required' });
    if (req.method === 'GET' && url.pathname === api) return json(200, { applications: [...applications.values()] });
    const [applicationId, action] = url.pathname.slice(api.length + 1).split('/');
    const application = applications.get(applicationId);
    if (!application) return json(404, { error_code: 'application_not_found' });
    if (req.method === 'GET' && !action) return json(200, { application });
    if (req.headers['x-csrf-token'] !== csrf || req.headers.origin !== `http://127.0.0.1:${fixture.address().port}`) {
      return json(403, { error_code: 'csrf_invalid' });
    }
    let bytes = '';
    for await (const chunk of req) bytes += chunk;
    const body = JSON.parse(bytes);
    actions.push({ action, body });
    if (action === 'approve' && body.expected_version === 'first') {
      application.review.expected_version = 'second';
      return json(409, { error_code: 'review_changed' });
    }
    if (action === 'approve') {
      assert.equal(body.expected_version, 'second');
      application.status = 'approved';
      application.grant = { id: 'existing-subscription', current_period_end: 1702592000 };
    } else {
      application.status = 'declined';
      application.reason = body.reason;
    }
    delete application.review;
    return json(200, { application });
  }
  if (url.pathname === detail && req.method === 'GET') scans++;
  const path = resolve(dist, '.' + url.pathname);
  if (!path.startsWith(dist + sep)) return json(404, {});
  const target = extname(path) ? path : resolve(dist, 'index.html');
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  try {
    const payload = await readFile(target);
    res.writeHead(200, { 'Content-Type': mime[extname(target)] ?? 'application/octet-stream' });
    res.end(payload);
  } catch { json(404, {}); }
});
await new Promise((accept, reject) => { fixture.once('error', reject); fixture.listen(0, '127.0.0.1', accept); });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE });
try {
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  assert.equal((await page.request.get(origin + detail)).status(), 200);
  await page.goto(origin + detail);
  const login = page.getByRole('link', { name: 'Sign in with a passkey' });
  assert.equal(await login.getAttribute('href'), `/auth/login?path=${encodeURIComponent(detail)}`);
  assert.equal(actions.length, 0);
  assert.equal(scans, 2);
  await login.click();
  await page.getByText('fixture-account', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, detail);

  const approve = page.getByRole('button', { name: 'Approve and activate' });
  await approve.click();
  await page.getByText('The application or subscription changed.', { exact: false }).waitFor();
  assert.equal(actions.length, 1);
  await approve.click();
  await page.getByText('Approval committed and subscription granted.').waitFor();
  assert.deepEqual(actions, [
    { action: 'approve', body: { expected_version: 'first' } }, { action: 'approve', body: { expected_version: 'second' } },
  ]);
  assert.equal(await approve.count(), 0);
  await page.reload();
  await page.getByText('existing-subscription').waitFor();

  await page.getByRole('link', { name: 'Review queue' }).click();
  const queued = page.getByRole('link', { name: new RegExp(nextId) });
  await queued.click();
  await page.getByRole('button', { name: 'Decline', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Confirm decline' }).isDisabled(), true);
  await page.getByLabel('Reason shown to the applicant').fill('Offer terms changed.');
  await page.getByRole('button', { name: 'Confirm decline' }).click();
  await page.getByText('Offer terms changed.', { exact: true }).waitFor();
  assert.deepEqual(actions.at(-1), { action: 'decline', body: { reason: 'Offer terms changed.' } });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  expired = true;
  await page.reload();
  await page.getByRole('link', { name: 'Sign in with a passkey' }).click();
  assert.equal(new URL(page.url()).pathname, `/applications/${nextId}`);
  await page.getByText('Offer terms changed.', { exact: true }).waitFor();
  denied = true;
  await page.reload();
  await page.getByText('This account has no review access.', { exact: false }).waitFor();
  assert.equal(await page.getByText('fixture-account', { exact: true }).count(), 0);
  assert.deepEqual(pageErrors, []);
  console.log('PASS: Ops email link, passkey return, explicit approval and decline, stale review, readback, expiry and role recovery.');
} finally {
  await browser.close();
  await new Promise((accept, reject) => { fixture.closeAllConnections(); fixture.close(error => error ? reject(error) : accept()); });
}
