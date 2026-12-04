import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const archive = resolve('dist/BaNCS-Studio-Windows.zip');
const root = await mkdtemp(join(tmpdir(), 'bancs-office-release-'));
const originalDirectory = process.cwd();
const vault = join(root, 'bancs-data');
let studio, browser, child;
try {
  execFileSync('tar.exe', ['-xf', archive, '-C', root]);
  process.chdir(root);
  assert.ok(existsSync('Start BaNCS Studio.cmd'));
  assert.ok(!existsSync('dist/server/simulation.js'));
  const load = name => import(pathToFileURL(join(root, 'dist/server', name + '.js')).href);
  const { createStudio, apiErrors } = await load('app');
  const { Settings } = await load('settings');
  const { mountFrontend } = await load('frontend');
  const portProbe = createServer();
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const host = '127.0.0.1:' + port;
  const source = Buffer.from('       IDENTIFICATION DIVISION.\n');
  const fields = (...parts) => Buffer.from(parts.join('\0') + '\0');
  let calls = 0;
  studio = await createStudio(await Settings.load(vault), host, async ({ argv }) => {
    calls++;
    assert.equal(argv.at(-2), 'd1be');
    const meta = [String(source.length), '1700000000', '640', '1000', '1000', '1'];
    const stdout = argv.at(-1).includes('find -H') ? fields('f', ...meta, 'OFFICE.cbl', 'V')
      : Buffer.concat([fields('81a0', ...meta), source]);
    return { stdout, stderr: Buffer.alloc(0), exitCode: 0, truncated: false };
  });
  await mountFrontend(studio.app, false, vault);
  studio.app.use(apiErrors);
  studio.http.listen(port, '127.0.0.1');
  await once(studio.http, 'listening');
  const executablePath = process.env.BANCS_TEST_BROWSER ?? [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter(Boolean).map(base => join(base, 'Microsoft/Edge/Application/msedge.exe')).find(existsSync);
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const origin = 'http://' + host;
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  await page.goto(origin + '/#launch=' + studio.launchSecret);
  const approve = page.getByRole('button', { name: 'Allow office access' });
  await approve.waitFor();
  assert.equal(calls, 0);
  assert.equal(await page.locator('header select').count(), 1);
  assert.equal(await page.getByLabel('Active server').inputValue(), 'd1be');
  await approve.click();
  await page.getByRole('button', { name: 'OFFICE.cbl', exact: true }).click();
  await page.getByRole('button', { name: 'Edit working copy' }).click();
  await page.getByText('Local working copy', { exact: true }).waitFor();
  await page.locator('.view-line').first().click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('      * OFFICE RELEASE CHECK');
  await page.getByRole('button', { name: 'Save local', exact: true }).click();
  await page.getByText('Saved to the local workspace.').waitFor();
  const [working] = await studio.workspace.list();
  assert.match(await readFile(working.localPath, 'utf8'), /OFFICE RELEASE CHECK/);
  assert.deepEqual(errors, []);
  await browser.close();
  await studio.close();
  await new Promise(resolve => studio.http.close(resolve));
  studio = undefined;
  // Exercise the packaged CLI twice. Without an authenticated browser it never initiates SSH.
  for (let launch = 0; launch < 2; launch++) {
    child = spawn(process.execPath, ['dist/server/index.js'], { cwd: root, windowsHide: true,
      env: { ...process.env, BANCS_PORT: String(port), BANCS_VAULT: vault }, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    const [ready] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) }),
      exited.then(() => { throw new Error('Packaged server exited before listening'); })]);
    assert.match(String(ready), /serving.*development/);
    assert.equal((await fetch(origin + '/api/config')).status, 401);
    child.kill();
    await exited;
    child = undefined;
  }
  console.info('Office ZIP passed clean extraction, D1 approval, checkout, browser save and repeated CLI startup.');
} finally {
  if (child && child.exitCode === null && !child.signalCode) { const exited = once(child, 'exit'); child.kill(); await exited; }
  await browser?.close();
  if (studio) {
    await studio.close();
    if (studio.http.listening) await new Promise(resolve => studio.http.close(resolve));
  }
  process.chdir(originalDirectory);
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
