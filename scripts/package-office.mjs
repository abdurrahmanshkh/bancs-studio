import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm } from 'node:fs/promises';

const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const clientOnly = new Set(['react', 'react-dom', 'scheduler', 'monaco-editor', 'lucide-react']);
const dependencies = Object.entries(lock.packages).filter(([path, info]) =>
  /^node_modules\/(?:@[^/]+\/)?[^/]+$/.test(path) && !info.dev && !clientOnly.has(path.slice('node_modules/'.length))
).map(([path]) => path);

const files = ['Start BaNCS Studio.cmd', 'package.json', 'dist/server', 'dist/shared', 'dist/client', 'docs', 'config.example.json', 'README.md', ...dependencies];
const temporary = `dist/office-${randomUUID()}.zip`;
try {
  const archive = spawnSync('tar.exe', ['-a', '-cf', temporary, '--exclude=dist/server/simulation.*', '-T', '-'], {
    input: files.join('\n') + '\n', stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true,
  });
  if (archive.error) throw archive.error;
  if (archive.status !== 0) throw new Error('Unable to package the Windows release.');
  await rename(temporary, 'dist/BaNCS-Studio-Windows.zip');
  console.info('Office package ready in dist/BaNCS-Studio-Windows.zip');
} finally {
  await rm(temporary, { force: true });
}
