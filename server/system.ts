import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, statfs } from 'node:fs/promises';

async function available(executable: string): Promise<boolean> {
  if (/[/\\]/.test(executable)) return access(executable, constants.F_OK).then(() => true, () => false);
  return new Promise(resolve => {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which';
    const child = spawn(finder, [executable], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
    child.once('error', () => resolve(false));
    child.once('exit', code => resolve(code === 0));
  });
}

export async function localTools(vault: string, editor?: string) {
  const [ssh, scp, code, storage] = await Promise.all([
    available('ssh'), available('scp'), available(editor ?? (process.platform === 'win32' ? 'code.cmd' : 'code')),
    statfs(vault).catch(() => null),
  ]);
  return { node: process.version, platform: process.platform, ssh, scp, code,
    availableBytes: storage ? storage.bavail * storage.bsize : null };
}

export function openBrowser(url: string): Promise<boolean> {
  return new Promise(resolve => {
    const windows = process.platform === 'win32';
    const command = windows ? 'powershell.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = windows
      ? ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:BANCS_STUDIO_BROWSER_URL']
      : [url];
    const child = spawn(command, args, {
      stdio: 'ignore', windowsHide: true, env: { ...process.env, BANCS_STUDIO_BROWSER_URL: url }, timeout: 5000,
    });
    child.once('error', () => resolve(false));
    child.once('exit', code => resolve(code === 0));
  });
}
