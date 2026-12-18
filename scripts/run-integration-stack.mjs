import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const databaseUrl = 'postgresql://postgres:postgres@localhost:5432/bettapay_test?schema=public';
const redisUrl = 'redis://localhost:6379';
const env = {
  ...process.env,
  DATABASE_URL: databaseUrl,
  REDIS_URL: redisUrl,
  E2E_API_URL: 'http://localhost:3000',
};
const composeArgs = ['compose', '-f', 'docker-compose.test.yml'];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    stdio: 'inherit',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status ?? result.signal}`);
  }
}

try {
  run('docker', [...composeArgs, 'up', '--build', '-d', '--wait', 'postgres', 'redis']);
  run('pnpm', ['exec', 'prisma', 'db', 'push']);
  run('docker', [...composeArgs, 'up', '--build', '-d', '--wait']);
  run(process.execPath, [
    '--experimental-test-coverage',
    '--import', './scripts/test-env.mjs',
    '--loader', 'ts-node/esm',
    '--test',
    'services/api-gateway/tests/integration/payment-to-settlement.test.ts',
  ]);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  const teardown = spawnSync('docker', [...composeArgs, 'down', '--remove-orphans'], {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  if (teardown.error || teardown.status !== 0) {
    console.error('Failed to tear down the test Compose stack.');
    process.exitCode = 1;
  }
}