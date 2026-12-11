/** Browser contract for the compiled customer UI against an isolated synthetic Billing fixture. */
import assert from 'node:assert/strict';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startFixture } from './browser-simulation-server.mjs';

const module = process.env.PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(module) ? pathToFileURL(module).href : module);
const launch = { headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) };
const fixture = await startFixture({ port: 0, applicationPlans: ['agents-go', 'agents-plus'], dropApplicationAcknowledgement: true, artifacts: resolve('.temp/customer-application-browser') });
let browser;
try {
  browser = await chromium.launch(launch);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', failure => pageErrors.push(failure.message));
  const url = path => `${fixture.origin}${path}`;

  await context.request.post(url('/__fixture/reset'), { data: { authenticated: false } });
  await page.goto(url('/'));
  await page.getByRole('heading', { name: 'Apply for a subscription' }).waitFor();
  const go = page.locator('.plan-option').filter({ has: page.getByText('Agents Go', { exact: true }) });
  await go.locator('summary').click();
  await go.getByRole('button', { name: 'Apply', exact: false }).click();
  const guestSignIn = new URL(await page.getByRole('link', { name: 'Sign in to apply' }).getAttribute('href'), fixture.origin);
  assert.equal(guestSignIn.pathname, '/auth/login');
  assert.equal(guestSignIn.searchParams.get('plan'), 'agents-go');
  assert.ok(!fixture.events.some(event => event.path === '/api/billing' || event.path === '/auth/login'));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  console.log('PASS: public landing lets a guest choose a plan and opt into sign-in without a private billing request');

  await context.request.post(url('/__fixture/reset'), { data: {} });
  const destination = 'https://adash-staging.moesegfault.dev/billing/return';
  const query = `app=agents&plan=agents-go&return_to=${encodeURIComponent(destination)}`;
  await page.goto(url(`/?${query}`));
  const submit = page.getByRole('button', { name: 'Submit application' });
  await submit.click();
  await page.locator('#apply [role=alert]').waitFor();
  await page.reload();
  await page.getByText('Awaiting review', { exact: true }).waitFor();
  const firstWrites = fixture.events.filter(event => event.path === '/api/applications' && event.method === 'POST');
  assert.equal(firstWrites.length, 1);
  assert.equal(firstWrites[0].csrf, 'synthetic-csrf');
  assert.match(firstWrites[0].key, /^[a-f0-9-]{36}$/);
  await page.getByRole('link', { name: 'My subscriptions' }).click();
  await page.getByText('No subscriptions yet').waitFor();
  assert.equal(await page.locator('.application-row').count(), 1);
  console.log('PASS: an ambiguous response recovers the committed application on reload without allocating a subscription');

  const result = await context.request.post(url('/__fixture/approve-application'), { data: { id: 'fixture-application-1' } });
  assert.equal(result.status(), 200);
  await page.reload();
  await page.locator('.subscription-row').getByText('Agents Go', { exact: true }).waitFor();
  await page.locator('.application-row').getByText('Approved', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Return to app' }).getAttribute('href'), destination);
  await page.goto(url(`/?${query}`));
  await page.getByRole('button', { name: 'Request renewal' }).click();
  await page.getByText('Awaiting review', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'View application history' }).click();
  await page.getByRole('button', { name: 'Withdraw application' }).click();
  await page.locator('.application-row').getByText('Withdrawn', { exact: true }).waitFor();
  assert.equal(await page.locator('.subscription-row').count(), 1);
  console.log('PASS: approval updates ownership, renewal opens a new request, and withdrawal keeps the existing subscription');

  await page.goto(url(`/?${query}#activate`));
  await page.getByRole('textbox', { name: 'Activation code' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/account');
  assert.equal(await page.getByRole('link', { name: 'Return to app' }).getAttribute('href'), destination);
  assert.deepEqual(pageErrors, []);
  console.log('PASS: legacy activation deep link preserves the exact product continuation');
} finally {
  await browser?.close();
  await fixture.close();
}
