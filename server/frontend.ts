import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import express from 'express';
import type { Express } from 'express';
import { AppError } from '../shared/contracts.js';

async function ensureVaultIsPrivate(front: string, vault: string) {
  const [publicPath, localPath] = await Promise.all([
    realpath(front).catch(() => front), realpath(vault).catch(() => vault),
  ]);
  const fromFrontend = relative(publicPath, localPath);
  if (fromFrontend === '' || (!isAbsolute(fromFrontend) && fromFrontend !== '..' && !fromFrontend.startsWith('..' + sep))) {
    throw new AppError('Choose a vault location outside the folder that serves browser assets.');
  }
}

export async function mountFrontend(app: Express, dev: boolean, vault?: string) {
  const front = resolve(dev ? 'dist/dev-client' : 'dist/client');
  if (vault) await ensureVaultIsPrivate(front, vault);
  const htmlPath = join(front, 'index.html');
  let close = async () => {};
  if (dev) {
    const { build } = await import('vite');
    const watcher = await build({ build: { outDir: front, watch: {} } });
    if (!('on' in watcher)) throw new AppError('The client build watcher could not start.');
    close = () => watcher.close();
    try {
      await new Promise<void>((resolve, reject) => {
        watcher.on('event', event => {
          if (event.code === 'BUNDLE_END') void event.result.close();
          if (event.code === 'END') resolve();
          if (event.code === 'ERROR') reject(event.error);
        });
      });
    } catch (error) {
      await close();
      throw error;
    }
  }
  const builtHtml = await readFile(htmlPath, 'utf8');
  app.use(express.static(front, { index: false, dotfiles: 'deny' }));
  app.get('/', async (_req, res) => {
    const html = dev ? await readFile(htmlPath, 'utf8') : builtHtml;
    res.set('Cache-Control', 'no-store').type('html').send(html.replaceAll('<script', `<script nonce="${res.locals.scriptNonce}"`));
  });
  return close;
}
