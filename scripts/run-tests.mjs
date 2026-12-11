import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const outDir = '/tmp/drifter-tests';
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const testFiles = fs
  .readdirSync('test')
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => path.join('test', name));

if (testFiles.length === 0) {
  console.error('No test files found in test/');
  process.exit(1);
}

const esbuildBin = path.join('node_modules', '.bin', 'esbuild');

const bundledFiles = [];
for (const file of testFiles) {
  const outFile = path.join(outDir, `${path.basename(file, '.ts')}.mjs`);
  execFileSync(
    esbuildBin,
    [
      file,
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--alias:cloudflare:workers=./test/mocks/cloudflare-workers.ts',
      `--outfile=${outFile}`,
    ],
    { stdio: 'inherit' }
  );
  bundledFiles.push(outFile);
}

execFileSync(process.execPath, ['--test', ...bundledFiles], { stdio: 'inherit' });
