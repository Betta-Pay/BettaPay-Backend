import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEnv, validateEnvOrExit } from './index.js';

// Valid Stellar C-strkey (C + 55 chars from A-Z,2-7 = 56 total)
const VALID_CONTRACT_ID = 'C' + 'A'.repeat(55);

// #1252: GOVERNANCE_CONTRACT_ID/ADMIN_ADDRESS/ADMIN_SECRET are validated in
// production via the real checksummed StrKey check (matching the existing
// validateStellarAddress convention for G-addresses), not just format —
// so these fixtures must be genuinely valid strkeys, not repeated
// characters. Generated once (fixed payload bytes), not derived at runtime.
const VALID_GOVERNANCE_CONTRACT_ID =
  'CAIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRDB3V';
const VALID_ADMIN_ADDRESS =
  'GAZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTHCM6';
const VALID_ADMIN_SECRET =
  'SBCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEJ5R7';

function validEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'test',
    JWT_SECRET: 'a'.repeat(32),
    GOOGLE_CLIENT_ID: 'test-client-id',
    INTER_SERVICE_SECRET: 'a'.repeat(16),
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
    SETTLEMENT_CONTRACT_ID: VALID_CONTRACT_ID,
    GOVERNANCE_CONTRACT_ID: VALID_GOVERNANCE_CONTRACT_ID,
    ADMIN_ADDRESS: VALID_ADMIN_ADDRESS,
    ADMIN_SECRET: VALID_ADMIN_SECRET,
    FIELD_ENCRYPTION_KEY: 'b'.repeat(32),
    ...overrides,
  };
}

test('validateEnv returns parsed config when all required variables are valid', () => {
  const env = validateEnv(validEnv());
  assert.equal(env.JWT_SECRET, 'a'.repeat(32));
  assert.deepEqual(env.CONTRACT_IDS, [VALID_CONTRACT_ID]);
});

test('validateEnv throws with a human-readable message for a too-short secret', () => {
  assert.throws(
    () => validateEnv(validEnv({ JWT_SECRET: 'short' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JWT_SECRET: JWT_SECRET must be at least 32 characters \(got 5\)/);
      return true;
    },
  );
});

test('validateEnv throws listing every invalid variable, not just the first', () => {
  assert.throws(
    () => validateEnv(validEnv({ JWT_SECRET: 'short', INTER_SERVICE_SECRET: 'x' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JWT_SECRET/);
      assert.match(error.message, /INTER_SERVICE_SECRET/);
      return true;
    },
  );
});

test('validateEnv throws when a required variable is missing entirely', () => {
  const { DATABASE_URL, ...withoutDatabaseUrl } = validEnv();
  assert.throws(
    () => validateEnv(withoutDatabaseUrl),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /DATABASE_URL/);
      return true;
    },
  );
});

test('validateEnvOrExit returns parsed config on valid input without exiting', () => {
  const originalExit = process.exit;
  let exitCalled = false;
  process.exit = ((() => {
    exitCalled = true;
  }) as unknown) as typeof process.exit;

  try {
    const env = validateEnvOrExit(validEnv());
    assert.equal(exitCalled, false);
    assert.equal(env.JWT_SECRET, 'a'.repeat(32));
  } finally {
    process.exit = originalExit;
  }
});

test('validateEnvOrExit logs a clean message and exits with code 1 on invalid input', () => {
  const originalExit = process.exit;
  const originalConsoleError = console.error;
  let exitCode: number | undefined;
  let loggedMessage = '';

  process.exit = ((code?: number) => {
    exitCode = code;
    throw new Error('process.exit called');
  }) as unknown as typeof process.exit;
  console.error = ((message: string) => {
    loggedMessage = message;
  }) as typeof console.error;

  try {
    assert.throws(() => validateEnvOrExit(validEnv({ JWT_SECRET: 'short' })), /process\.exit called/);
    assert.equal(exitCode, 1);
    assert.match(loggedMessage, /JWT_SECRET: JWT_SECRET must be at least 32 characters \(got 5\)/);
  } finally {
    process.exit = originalExit;
    console.error = originalConsoleError;
  }
});

test('validateEnv allows weak/default secrets in non-production environments', () => {
  // Test/dev envs allow defaults
  const envDev = validateEnv(validEnv({ NODE_ENV: 'development', JWT_SECRET: 'super-secret-development-key-please-change' }));
  assert.equal(envDev.JWT_SECRET, 'super-secret-development-key-please-change');

  // Test/dev envs allow simple secrets
  const envTest = validateEnv(validEnv({ NODE_ENV: 'test', JWT_SECRET: 'a'.repeat(32) }));
  assert.equal(envTest.JWT_SECRET, 'a'.repeat(32));
});

test('validateEnv in production throws for default development secrets', () => {
  const defaults = [
    'super-secret-development-key-please-change',
    'change-me-to-a-long-random-secret-before-production'
  ];

  for (const secret of defaults) {
    assert.throws(
      () => validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', JWT_SECRET: secret })),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /JWT_SECRET: JWT_SECRET cannot be a default development value in production/);
        return true;
      }
    );
  }
});

test('validateEnv in production throws for placeholder-containing secrets', () => {
  assert.throws(
    () => validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', JWT_SECRET: 'prod-key-but-please-change-it-later-ok' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JWT_SECRET: JWT_SECRET cannot contain development placeholders/);
      return true;
    }
  );
});

test('validateEnv in production throws for secrets lacking unique characters', () => {
  assert.throws(
    () => validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', JWT_SECRET: 'a'.repeat(32) })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JWT_SECRET: JWT_SECRET is too weak: must contain at least 8 unique characters/);
      return true;
    }
  );
});

test('validateEnv in production throws for secrets lacking complexity mix', () => {
  // Lowercase only (meets unique chars requirement)
  assert.throws(
    () => validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', JWT_SECRET: 'abcdefghijklmnopqrstuvwxyzabcdef' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JWT_SECRET: JWT_SECRET is too weak: must include a mix of uppercase letters, lowercase letters, and digits or special characters/);
      return true;
    }
  );

  // Mixed case but no digits/symbols
  assert.throws(
    () => validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', JWT_SECRET: 'abcdefghijklmnopqrstuvwxyzABCDEF' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JWT_SECRET: JWT_SECRET is too weak: must include a mix of uppercase letters, lowercase letters, and digits or special characters/);
      return true;
    }
  );
});

test('validateEnv in production succeeds with a strong, complex secret', () => {
  const strongSecret = 'P@ssw0rd123_Very_Strong_And_Complex_Key!';
  const env = validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', JWT_SECRET: strongSecret }));
  assert.equal(env.JWT_SECRET, strongSecret);
});

test('validateEnv in production throws for the .env.example FIELD_ENCRYPTION_KEY placeholder', () => {
  assert.throws(
    () => validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', FIELD_ENCRYPTION_KEY: 'change-me-to-a-long-random-encryption-key-before-prod' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /FIELD_ENCRYPTION_KEY: FIELD_ENCRYPTION_KEY cannot be a default development value in production/);
      return true;
    },
  );
});

test('validateEnv in production throws for the .env.example INTER_SERVICE_SECRET placeholder', () => {
  assert.throws(
    () => validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', INTER_SERVICE_SECRET: 'dev-inter-service-secret-min-16-chars' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /INTER_SERVICE_SECRET: INTER_SERVICE_SECRET cannot be a default development value in production/);
      return true;
    },
  );
});

test('validateEnv in production throws for an ADMIN_API_KEY containing a development placeholder', () => {
  assert.throws(
    () => validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', ADMIN_API_KEY: 'a'.repeat(20) + '-please-change' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /ADMIN_API_KEY: ADMIN_API_KEY cannot contain development placeholders/);
      return true;
    },
  );
});

test('validateEnv in production allows a missing (optional) ADMIN_API_KEY', () => {
  const env = validateEnv(validEnv({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://localhost:3000', JWT_SECRET: 'P@ssw0rd123_Very_Strong_And_Complex_Key!' }));
  assert.equal(env.ADMIN_API_KEY, undefined);
});

test('validateEnv in production succeeds with strong, non-placeholder values for all three secrets', () => {
  const env = validateEnv(validEnv({
    NODE_ENV: 'production',
    ALLOWED_ORIGINS: 'https://localhost:3000',
    JWT_SECRET: 'P@ssw0rd123_Very_Strong_And_Complex_Key!',
    FIELD_ENCRYPTION_KEY: 'Qx7!mK2p_random_encryption_material_09',
    INTER_SERVICE_SECRET: 'Zr4#service_to_service_shared_secret',
    ADMIN_API_KEY: 'Admin_Key_With_Real_Entropy_8812!',
  }));
  assert.equal(env.FIELD_ENCRYPTION_KEY, 'Qx7!mK2p_random_encryption_material_09');
  assert.equal(env.INTER_SERVICE_SECRET, 'Zr4#service_to_service_shared_secret');
  assert.equal(env.ADMIN_API_KEY, 'Admin_Key_With_Real_Entropy_8812!');
});

test('validateEnv allows dev placeholders for FIELD_ENCRYPTION_KEY/INTER_SERVICE_SECRET outside production', () => {
  const env = validateEnv(validEnv({
    NODE_ENV: 'development',
    FIELD_ENCRYPTION_KEY: 'change-me-to-a-long-random-encryption-key-before-prod',
    INTER_SERVICE_SECRET: 'dev-inter-service-secret-min-16-chars',
  }));
  assert.equal(env.FIELD_ENCRYPTION_KEY, 'change-me-to-a-long-random-encryption-key-before-prod');
  assert.equal(env.INTER_SERVICE_SECRET, 'dev-inter-service-secret-min-16-chars');
});

// #1252 — a bare min(1) check let placeholders like "GA_TEST" pass. These
// confirm the real (checksummed) strkey format is enforced in production.
test('validateEnv in production throws for a placeholder GOVERNANCE_CONTRACT_ID', () => {
  assert.throws(
    () =>
      validateEnv(
        validEnv({
          NODE_ENV: 'production',
          ALLOWED_ORIGINS: 'https://localhost:3000',
          GOVERNANCE_CONTRACT_ID: 'GA_TEST',
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /GOVERNANCE_CONTRACT_ID must be a valid Soroban contract strkey/,
      );
      return true;
    },
  );
});

test('validateEnv in production throws for a placeholder ADMIN_ADDRESS', () => {
  assert.throws(
    () =>
      validateEnv(
        validEnv({
          NODE_ENV: 'production',
          ALLOWED_ORIGINS: 'https://localhost:3000',
          ADMIN_ADDRESS: 'GA_TEST',
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /ADMIN_ADDRESS must be a valid Stellar Ed25519 public key/,
      );
      return true;
    },
  );
});

test('validateEnv in production throws for a placeholder ADMIN_SECRET', () => {
  assert.throws(
    () =>
      validateEnv(
        validEnv({
          NODE_ENV: 'production',
          ALLOWED_ORIGINS: 'https://localhost:3000',
          ADMIN_SECRET: 'SA_TEST',
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /ADMIN_SECRET must be a valid Stellar Ed25519 secret seed/,
      );
      return true;
    },
  );
});

test('validateEnv does not enforce strkey format for GOVERNANCE_CONTRACT_ID/ADMIN_ADDRESS/ADMIN_SECRET outside production', () => {
  const env = validateEnv(
    validEnv({
      GOVERNANCE_CONTRACT_ID: 'GA_TEST',
      ADMIN_ADDRESS: 'GA_TEST',
      ADMIN_SECRET: 'SA_TEST',
    }),
  );
  assert.equal(env.GOVERNANCE_CONTRACT_ID, 'GA_TEST');
});

test('validateEnv accepts default settlement batching env values', () => {
  const env = validateEnv(validEnv());
  assert.equal(env.BATCH_INTERVAL_SECONDS, 300);
  assert.equal(env.BATCH_MIN_COUNT, 2);
  // #819 — unset BATCH_VOLUME_THRESHOLD yields the documented default (0).
  assert.equal(env.BATCH_VOLUME_THRESHOLD, 0);
});

test('validateEnv coerces BATCH_VOLUME_THRESHOLD to a non-negative integer', () => {
  const env = validateEnv(validEnv({ BATCH_VOLUME_THRESHOLD: '2500' }));
  assert.equal(env.BATCH_VOLUME_THRESHOLD, 2500);
  assert.equal(typeof env.BATCH_VOLUME_THRESHOLD, 'number');
});

test('validateEnv rejects invalid BATCH_VOLUME_THRESHOLD values', () => {
  for (const value of ['-1', 'abc', '']) {
    assert.throws(
      () => validateEnv(validEnv({ BATCH_VOLUME_THRESHOLD: value })),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /BATCH_VOLUME_THRESHOLD/);
        return true;
      },
    );
  }
});

test('validateEnv rejects BATCH_INTERVAL_SECONDS out of range', () => {
  for (const value of ['0', '-1', '86401', 'abc']) {
    assert.throws(
      () => validateEnv(validEnv({ BATCH_INTERVAL_SECONDS: value })),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /BATCH_INTERVAL_SECONDS/);
        return true;
      },
    );
  }
});

test('validateEnv rejects BATCH_MIN_COUNT out of range', () => {
  for (const value of ['0', '-1', '10001', 'abc']) {
    assert.throws(
      () => validateEnv(validEnv({ BATCH_MIN_COUNT: value })),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /BATCH_MIN_COUNT/);
        return true;
      },
    );
  }
});

test('validateEnv accepts valid BULLMQ_WAITING_DEGRADED_THRESHOLD and defaults to 1000', () => {
  const envDefault = validateEnv(validEnv());
  assert.equal(envDefault.BULLMQ_WAITING_DEGRADED_THRESHOLD, 1000);

  const envCustom = validateEnv(validEnv({ BULLMQ_WAITING_DEGRADED_THRESHOLD: '500' }));
  assert.equal(envCustom.BULLMQ_WAITING_DEGRADED_THRESHOLD, 500);
});

test('validateEnv rejects non-positive or invalid BULLMQ_WAITING_DEGRADED_THRESHOLD', () => {
  for (const value of ['0', '-1', '-100', 'abc']) {
    assert.throws(
      () => validateEnv(validEnv({ BULLMQ_WAITING_DEGRADED_THRESHOLD: value })),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /BULLMQ_WAITING_DEGRADED_THRESHOLD/);
        return true;
      },
    );
  }
});

// #1254 — GOOGLE_CLIENT_ID (and any future service-specific key) is only
// required for the service that actually reads it.
test('validateEnv does not require GOOGLE_CLIENT_ID for fx-engine, settlement-engine, or indexer', () => {
  const { GOOGLE_CLIENT_ID, ...withoutGoogleClientId } = validEnv();
  for (const service of ['fx-engine', 'settlement-engine', 'indexer'] as const) {
    assert.doesNotThrow(() => validateEnv(withoutGoogleClientId, service));
  }
});

test('validateEnv still requires GOOGLE_CLIENT_ID for api-gateway', () => {
  const { GOOGLE_CLIENT_ID, ...withoutGoogleClientId } = validEnv();
  assert.throws(
    () => validateEnv(withoutGoogleClientId, 'api-gateway'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /GOOGLE_CLIENT_ID: is required for api-gateway/);
      return true;
    },
  );
});

test('validateEnv defaults to the api-gateway (strictest) requirements when service is omitted', () => {
  const { GOOGLE_CLIENT_ID, ...withoutGoogleClientId } = validEnv();
  assert.throws(() => validateEnv(withoutGoogleClientId));
});

test('validateEnvOrExit passes the service through to validateEnv, so fx-engine starts cleanly without GOOGLE_CLIENT_ID', () => {
  const { GOOGLE_CLIENT_ID, ...withoutGoogleClientId } = validEnv();
  const errors: string[] = [];

  const result = validateEnvOrExit(
    withoutGoogleClientId,
    { error: (_obj, msg) => errors.push(msg) },
    'fx-engine',
  );

  assert.deepEqual(errors, []);
  assert.equal(result.DATABASE_URL, withoutGoogleClientId.DATABASE_URL);
});

test('validateEnvOrExit logs and exits for api-gateway when GOOGLE_CLIENT_ID is missing', () => {
  const { GOOGLE_CLIENT_ID, ...withoutGoogleClientId } = validEnv();
  const errors: string[] = [];
  const originalExit = process.exit;
  (process as unknown as { exit: (code?: number) => never }).exit = ((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never;
  try {
    assert.throws(() =>
      validateEnvOrExit(withoutGoogleClientId, { error: (_obj, msg) => errors.push(msg) }, 'api-gateway'),
    );
  } finally {
    process.exit = originalExit;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /GOOGLE_CLIENT_ID: is required for api-gateway/);
});
