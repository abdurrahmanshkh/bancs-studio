import { resolve } from 'node:path';
import { AppError } from '../shared/contracts.js';
import { apiErrors, createStudio } from './app.js';
import { Settings } from './settings.js';
import { openBrowser } from './system.js';
import { mountFrontend } from './frontend.js';
import { lockVault } from './vault.js';

async function start() {
  const port = Number(process.env.BANCS_PORT ?? 4173);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new AppError('BANCS_PORT must be an integer between 1024 and 65535.');
  const host = `127.0.0.1:${port}`;
  const vault = resolve(process.env.BANCS_VAULT ?? 'bancs-data');
  const release = await lockVault(vault);
  let cleanup = async () => {};
  try {
    const settings = await Settings.load(vault);
    const studio = await createStudio(settings, host);
    cleanup = studio.close;
    const development = process.argv.includes('--dev');
    const closeFrontend = await mountFrontend(studio.app, development, vault);
    studio.app.use(apiErrors);
    cleanup = async () => {
      const closeHttp = !studio.http.listening ? Promise.resolve() : new Promise<void>(resolve => studio.http.close(() => resolve()));
      await studio.close();
      await closeFrontend();
      await closeHttp;
    };
    await new Promise<void>((resolve, reject) => {
      studio.http.once('error', reject);
      studio.http.listen(port, '127.0.0.1', resolve);
    });
    let stopping = false;
    async function stop() {
      if (stopping) return;
      stopping = true;
      try { await cleanup(); } finally { await release(); }
    }
    process.once('SIGINT', () => void stop());
    process.once('SIGTERM', () => void stop());
    console.info(`BaNCS Studio is serving http://${host} in ${settings.current().mode} mode.`);
    if (process.argv.includes('--open') && !await openBrowser(`http://${host}/#launch=${studio.launchSecret}`)) {
      console.error('The default browser could not be opened. Set a default browser, then restart BaNCS Studio.');
    }
  } catch (error) {
    await cleanup().catch(() => undefined);
    await release().catch(() => undefined);
    throw error;
  }
}

start().catch(error => {
  const safe = error instanceof AppError ? error.message : (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
    ? 'The loopback port is occupied. Choose another BANCS_PORT.'
    : 'Startup failed. Check the local build, configuration and vault permissions.';
  console.error(safe);
  process.exitCode = 1;
});
