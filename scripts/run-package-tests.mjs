import { spawnSync } from 'node:child_process';

const testFiles = process.argv.slice(2);
if (testFiles.length === 0) {
  throw new Error('Pass the package test files as arguments.');
}

const result = spawnSync(process.execPath, [
  '--experimental-test-coverage',
  '--import', '../../scripts/test-env.mjs',
  '--loader', 'ts-node/esm',
  '--test',
  '--test-concurrency=1',
  ...testFiles,
], { stdio: 'inherit', env: process.env });

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;