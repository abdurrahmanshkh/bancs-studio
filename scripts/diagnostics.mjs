import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const windows = process.platform === 'win32';
const found = command => spawnSync(windows ? 'where.exe' : 'which', [command], { windowsHide: true, stdio: 'ignore' }).status === 0;
console.table({
  node: process.version,
  platform: process.platform,
  npm: found(windows ? 'npm.cmd' : 'npm'),
  ssh: found('ssh'),
  scp: found('scp'),
  vscode: found(windows ? 'code.cmd' : 'code'),
  sshConfigExists: existsSync(join(homedir(), '.ssh', 'config')),
  productionBuild: existsSync('dist/client/index.html'),
  vault: resolve(process.env.BANCS_VAULT ?? 'bancs-data'),
});
