#!/usr/bin/env node
// Clicks through the real web UI in headless Chrome against a temporary copy
// of the sample data, and fails on any console error or broken step.
//
//   npm run ui-smoke
//   npm run ui-smoke -- --screenshot docs/screenshot.png
//
// Needs Playwright with Chromium. It uses a local install if there is one
// (npm i --no-save playwright), otherwise the global one.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { RepoRegistry } from '../src/server/repos.js';
import { ReviewStore } from '../src/review/store.js';
import { createApp } from '../src/server/app.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @returns {Promise<any>} */
async function loadPlaywright() {
  // Playwright is optional, so it is not a dependency; a variable specifier
  // keeps the type checker from requiring it.
  const name = 'playwright';
  try {
    return await import(name);
  } catch {
    const globalRoot = execFileSync('npm', ['root', '-g']).toString().trim();
    return await import(pathToFileURL(join(globalRoot, 'playwright', 'index.mjs')).href);
  }
}

const shotArg = process.argv.indexOf('--screenshot');
const screenshotPath = shotArg >= 0 ? resolve(String(process.argv[shotArg + 1])) : null;

const data = mkdtempSync(join(tmpdir(), 'redline-ui-'));
execFileSync(process.execPath, [join(ROOT, 'scripts', 'seed.js'), '--data', data], { stdio: 'ignore' });
const server = createApp({
  registry: new RepoRegistry([join(data, 'repos')]),
  store: new ReviewStore(data),
  publicDir: join(ROOT, 'public'),
  user: 'Sam Reviewer',
});
await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

const { chromium } = await loadPlaywright();
const browser = await chromium.launch();
/** @type {string[]} */
const problems = [];
let step = 'start';
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  page.on('console', (/** @type {any} */ m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(`${step}: console ${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (/** @type {Error} */ e) => problems.push(`${step}: page error: ${e.message}`));

  step = 'dashboard';
  await page.goto(base + '/');
  await page.getByText('Track expiry dates and warn about items that expire soon').waitFor();
  assert.equal(await page.locator('table.list tbody tr').count(), 3, 'three open changes');
  await page.getByRole('tab', { name: 'Abandoned' }).click();
  await page.getByText('Export the report as CSV').waitFor();

  step = 'start a review';
  await page.goto(base + '/#/repo/tidewatch');
  await page.locator('#head').selectOption('experiment/csv-export');
  await page.getByText('1 commit, 1 file changed').waitFor();
  await page.locator('#title').fill('Export tides as CSV, take two');
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.waitForURL(/#\/change\/5$/);
  await page.getByText('tidewatch/export.py').first().waitFor();

  step = 'comment on a line';
  await page.goto(base + '/#/change/3');
  await page.locator('section.file[data-path="tidewatch/report.py"]').waitFor();
  await page.getByRole('button', { name: 'Comment on new line 10' }).first().click();
  await page.getByRole('textbox', { name: 'Comment on new line 10' }).fill('Should the column widths come from the data?');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.locator('.thread').getByText('Should the column widths come from the data?').waitFor();

  step = 'reply and resolve';
  await page.locator('.thread').getByRole('button', { name: 'Reply' }).click();
  await page.getByRole('textbox', { name: 'Reply' }).fill('Fixed widths are fine for now.');
  await page.getByRole('textbox', { name: 'Reply' }).press('Control+Enter');
  await page.locator('.thread').getByText('Fixed widths are fine for now.').waitFor();
  await page.locator('.thread').getByRole('button', { name: 'Resolve' }).click();
  await page.locator('.thread.resolved').waitFor();

  step = 'edit own comment';
  await page.locator('.thread .comment').first().getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('textbox', { name: 'Edit comment' }).fill('Should the column widths come from the data instead?');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.locator('.thread').getByText('from the data instead?').waitFor();

  step = 'binary and mode changes';
  await page.getByText('Binary file not shown.').waitFor();
  await page.locator('section.file[data-path="run.sh"]').getByText('Only the file mode changed.').waitFor();

  step = 'expand context';
  await page.goto(base + '/#/change/1');
  const cli = page.locator('section.file[data-path="src/cli.js"]');
  await cli.getByRole('button', { name: /Show 18 hidden lines/ }).click();
  await cli.getByText("import { Inventory } from './inventory.js';").waitFor();

  step = 'split view and keyboard';
  await page.keyboard.press('u');
  await page.locator('table.diff-split').first().waitFor();
  await page.keyboard.press('u');
  await page.locator('table.diff-unified').first().waitFor();
  await page.keyboard.press('j');
  await page.keyboard.press('n');
  await page.keyboard.press('?');
  await page.locator('dialog.help[open]').waitFor();
  await page.keyboard.press('Escape');

  step = 'review';
  await page.locator('label').filter({ hasText: 'Approve' }).click();
  await page.getByRole('textbox', { name: 'Review summary' }).fill('Looks good once the date comparison has a comment.');
  await page.getByRole('button', { name: 'Submit review' }).click();
  await page.locator('.meta-row').getByText('Approved').waitFor();

  step = 'old patch set';
  await page.getByRole('tab', { name: /Patch set 1/ }).click();
  await page.getByText('You are looking at patch set 1.').waitFor();
  await page.locator('.thread').first().waitFor();
  await page.getByText('Reviews apply to the latest patch set (2).').waitFor();

  step = 'new patch set when nothing moved';
  await page.goto(base + '/#/change/1');
  await page.getByRole('button', { name: 'Update from branch' }).click();
  await page.locator('.toast-error').getByText('have not moved').waitFor();
  problems.splice(0, problems.length, ...problems.filter((p) => !p.includes('409')));

  step = 'abandon and reopen';
  await page.goto(base + '/#/change/2');
  await page.getByRole('button', { name: 'Abandon' }).click();
  await page.getByRole('button', { name: /click again to confirm/ }).click();
  await page.locator('.meta-row').getByText('Abandoned').waitFor();
  await page.getByRole('button', { name: 'Reopen' }).click();
  await page.locator('.meta-row').getByText('Approved').waitFor();

  if (screenshotPath) {
    step = 'screenshot';
    const fresh = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    await fresh.goto(base + '/#/change/1?ps=1');
    await fresh.locator('section.file[data-path="src/expiry.js"] .thread').first().waitFor();
    await fresh.screenshot({ path: screenshotPath });
  }
} catch (err) {
  problems.push(`${step}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
} finally {
  await browser.close();
  server.close();
  rmSync(data, { recursive: true, force: true });
}

if (problems.length > 0) {
  console.error('UI smoke test failed:\n' + problems.map((p) => `  - ${p}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log('UI smoke test passed: every step worked with no console errors.');
}
