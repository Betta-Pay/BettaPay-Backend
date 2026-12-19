import test from 'tape';
import { PUBLIC_PATHS } from '@bettapay/validation';
import { createTestApp } from './test-utils.js';

// Issue #1084 — auditRouteAuthPolicy must pass cleanly against the routes the
// gateway actually registers: every route without a preValidation hook has to
// be listed in PUBLIC_PATHS (or marked config.public).

// Every route without a preValidation hook is either in PUBLIC_PATHS or
// marked config.public — there are no known-unprotected exceptions left
// (#1207 added auth to GET /api/payments/:id and switched the audit to
// enforce mode, so a new unprotected route now fails at startup).

function captureWarnings() {
  const lines: string[] = [];
  return {
    lines,
    logger: {
      level: 'warn',
      stream: {
        write(chunk: string) {
          lines.push(chunk);
        },
      },
    },
  };
}

test('auditRouteAuthPolicy reports no unprotected gateway routes beyond the tracked list', async (t) => {
  const { lines, logger } = captureWarnings();
  const { app } = await createTestApp({ logger });

  const routeAuthWarnings = lines
    .filter((line) => line.includes('[route-auth]'))
    .map((line) => JSON.parse(line).msg as string);
  t.deepEqual(
    routeAuthWarnings.sort(),
    [],
    'every route has preValidation or is explicitly public',
  );

  await app.close();
  t.end();
});

test('gateway public routes listed in PUBLIC_PATHS are registered', async (t) => {
  const { app } = await createTestApp();

  const gatewayPublic: Array<[method: 'GET' | 'POST', url: string]> = [
    ['GET', '/api/health'],
    ['GET', '/api/health/live'],
    ['GET', '/api/health/all'],
    ['GET', '/api/docs/json'],
    ['POST', '/api/auth/challenge'],
    ['POST', '/api/auth/verify'],
    ['POST', '/api/auth/google'],
    ['POST', '/api/auth/wallet/verify'],
    ['POST', '/api/auth/refresh'],
    ['GET', '/api/rates'],
    ['GET', '/api/currencies'],
    ['GET', '/api/assets'],
    ['GET', '/api/quote'],
    ['GET', '/api/deployments'],
  ];

  for (const [method, url] of gatewayPublic) {
    t.ok(PUBLIC_PATHS.has(url), `${url} is documented in PUBLIC_PATHS`);
    t.ok(app.hasRoute({ method, url }), `${method} ${url} is registered on the gateway`);
  }

  await app.close();
  t.end();
});
