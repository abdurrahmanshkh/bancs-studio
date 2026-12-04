import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { apiErrors } from '../server/app.ts';
import { mountFrontend } from '../server/frontend.ts';
import { fixtureStudio } from '../tests/fixture.ts';

async function freePort() {
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

const browserPath = process.env.BANCS_TEST_BROWSER
  ?? (process.platform === 'win32'
    ? [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
      .map(root => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(existsSync)
    : ['/usr/bin/microsoft-edge', '/usr/bin/chromium'].find(existsSync));
if (!browserPath) throw new Error('Set BANCS_TEST_BROWSER to an installed Edge or Chromium executable.');

const path = await mkdtemp(join(tmpdir(), 'bancs-browser-'));
let studio, browser, closeFrontend;
try {
  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  studio = await fixtureStudio(path, host);
  closeFrontend = await mountFrontend(studio.app, process.env.BANCS_TEST_DEV === '1', path);
  studio.app.use(apiErrors);
  await new Promise(resolve => studio.http.listen(port, '127.0.0.1', resolve));
  browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--disable-background-networking'] });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(12000);
  const blocked = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route('**/*', async route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/') || url.startsWith('blob:') || url.startsWith('data:')) await route.continue();
    else { blocked.push(url); await route.abort(); }
  });
  await page.goto(`${origin}/#launch=${studio.launchSecret}`);
  await page.locator('header select').waitFor();
  assert.equal(await page.locator('header select').count(), 1);
  assert.equal(await page.getByRole('combobox', { name: 'Active server' }).inputValue(), 'd1be');
  await page.getByRole('button', { name: 'ACCTDEMO.cbl', exact: true }).click();
  await page.locator('.view-lines').getByText('IDENTIFICATION', { exact: false }).first().waitFor();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1366);
  if (process.env.BANCS_TEST_SCREENSHOT) await page.screenshot({ path: process.env.BANCS_TEST_SCREENSHOT });

  await page.getByRole('button', { name: 'Edit working copy', exact: true }).click();
  await page.getByText('Local working copy', { exact: true }).waitFor();
  const code = page.locator('.view-line').first();
  await code.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('      * BROWSER SMOKE');
  await page.getByRole('button', { name: 'Save local', exact: true }).waitFor().catch(async error => {
    const editor = await page.locator('.monaco-editor').evaluate(element => ({
      input: element.querySelector('textarea')?.getAttribute('readonly'),
      focused: document.activeElement?.className, lines: element.querySelector('.view-lines')?.textContent,
    }));
    throw new Error(JSON.stringify({ editor, errors }), { cause: error });
  });
  await page.getByRole('button', { name: 'Save local', exact: true }).click();
  await page.getByText('Saved to the local workspace.').waitFor();
  await page.getByRole('button', { name: 'Review push', exact: true }).click();
  await page.getByRole('textbox', { name: 'Change description' }).fill('Browser smoke');
  await page.getByRole('button', { name: 'Verify and review' }).click();
  await page.getByRole('dialog', { name: 'Review source push' }).getByText(/BROWSER SMOKE/).waitFor();
  await page.getByRole('button', { name: 'Confirm operation' }).click();
  await page.getByText('Server copy verified.').waitFor();
  await page.getByRole('button', { name: 'Review remote compile', exact: true }).click();
  await page.getByRole('dialog', { name: 'Review compile' }).getByRole('textbox').fill('CONFIRM');
  await page.getByRole('button', { name: 'Confirm operation' }).click();
  await page.getByText(/Compiler verification/).waitFor();

  await page.getByRole('button', { name: 'SQL Studio', exact: true }).click();
  await page.getByRole('button', { name: 'Run statement', exact: true }).click();
  await page.getByRole('columnheader', { name: 'ACCOUNT_ID', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Build schema index', exact: true }).click();
  await page.getByRole('button', { name: /ACCOUNTS/ }).first().click();
  await page.getByText('DDL INSPECTOR', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'Batch & Ops', exact: true }).click();
  await page.getByRole('button', { name: 'Load CAT jobs', exact: true }).click();
  await page.getByRole('button', { name: 'ACCTDEMO', exact: true }).click();
  await page.getByRole('button', { name: 'Review job', exact: true }).click();
  await page.getByRole('dialog', { name: 'Review batch' }).getByRole('textbox').fill('CONFIRM');
  await page.getByRole('button', { name: 'Confirm operation' }).click();
  await page.getByText('Candidate spool and sysout files', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'Code & Diff', exact: true }).click();
  await page.getByRole('combobox', { name: 'Active server' }).selectOption('d2be');
  await page.getByText('READ ONLY', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'ACCTDEMO.cbl', exact: true }).click();
  await page.getByText('Read-only preview', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Edit working copy', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Compare', exact: true }).click();
  await page.locator('.monaco-diff-editor').waitFor();
  await page.setViewportSize({ width: 1920, height: 1080 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1920);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.info('Edge smoke passed: authenticated launch, Monaco, checkout/edit/push, compiler, DB2 and DDL, CAT outputs, and D2 comparison at both laptop sizes.');
} finally {
  await browser?.close();
  await studio?.close();
  await closeFrontend?.();
  if (studio?.http.listening) await new Promise(resolve => studio.http.close(resolve));
  await rm(path, { recursive: true, force: true });
}
