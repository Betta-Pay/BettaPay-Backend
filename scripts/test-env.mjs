const defaults = {
  FIELD_ENCRYPTION_KEY: 'super-secret-32-character-encryption-key-for-bettapay!',
  JWT_SECRET: 'super-secret-development-key-please-change',
  GOOGLE_CLIENT_ID: 'local-dev-google-client',
  INTER_SERVICE_SECRET: 'dev-inter-service-secret',
  SETTLEMENT_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  GOVERNANCE_CONTRACT_ID: 'GA_TEST',
  ADMIN_ADDRESS: 'GA_TEST',
  ADMIN_SECRET: 'test-secret',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/bettapay_test?schema=public',
  REDIS_URL: 'redis://localhost:6379',
  TS_NODE_TRANSPILE_ONLY: 'true',
};

for (const [name, value] of Object.entries(defaults)) {
  process.env[name] ||= value;
}