import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { appendFile, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AppError } from '../shared/contracts.js';

export async function atomicWrite(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export function writeJson(path: string, data: unknown): Promise<void> {
  return atomicWrite(path, JSON.stringify(data, null, 2) + '\n');
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}

const appendQueues = new Map<string, Promise<void>>();
export async function appendJson(path: string, data: unknown): Promise<void> {
  const write = (appendQueues.get(path) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await appendFile(path, JSON.stringify(data) + '\n', { mode: 0o600, flush: true });
  });
  appendQueues.set(path, write);
  try {
    await write;
  } finally {
    if (appendQueues.get(path) === write) appendQueues.delete(path);
  }
}

export async function lockVault(path: string): Promise<() => Promise<void>> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const canonical = await realpath(path);
  const key = createHash('sha256').update(process.platform === 'win32' ? canonical.toLowerCase() : canonical).digest('hex');
  const guard = createServer(socket => socket.destroy());
  const busy = () => new AppError('BaNCS Studio is already running with this vault. Use its open browser window or close that instance first.', 409, 'VAULT_LOCKED');
  await new Promise<void>((resolve, reject) => {
    guard.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE' || error.code === 'EACCES' ? busy() : error));
    if (process.platform === 'win32') guard.listen(String.raw`\\.\pipe\bancs-studio-${key}`, resolve);
    else if (process.platform === 'linux') guard.listen('\0bancs-studio-' + key, resolve);
    else guard.listen(30000 + parseInt(key.slice(0, 6), 16) % 30000, '127.0.0.1', resolve);
  });
  const unlock = () => new Promise<void>(resolve => guard.close(() => resolve()));
  const lock = join(path, 'instance.lock');
  try {
    // Keep interoperability with earlier versions that only used the PID file.
    let previous: { pid?: number; protocol?: number } | null = null;
    try { previous = JSON.parse(await readFile(lock, 'utf8')); }
    catch (error) {
      if (error instanceof SyntaxError) {
        if (Date.now() - (await stat(lock)).mtimeMs < 3000) throw busy();
        previous = {};
      } else if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (previous) {
      if (previous.protocol !== 2 && Number.isSafeInteger(previous.pid) && previous.pid! > 0) {
        try { process.kill(previous.pid!, 0); throw busy(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw busy(); }
      }
      await unlink(lock);
    }
    const file = await open(lock, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify({ protocol: 2, pid: process.pid, startedAt: new Date().toISOString() }));
      await file.sync();
    } catch (error) {
      await unlink(lock).catch(() => undefined);
      throw error;
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlock();
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw busy();
    }
    throw error;
  }
  return async () => { try { await unlink(lock); } finally { await unlock(); } };
}
