import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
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
  const lock = join(path, 'instance.lock');
  try {
    const file = await open(lock, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      await file.sync();
    } catch (error) {
      await unlink(lock).catch(() => undefined);
      throw error;
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new AppError('This vault is locked. Close the running instance or follow stale-lock recovery in the Windows setup guide.', 409, 'VAULT_LOCKED');
    }
    throw error;
  }
  return async () => { await unlink(lock); };
}
