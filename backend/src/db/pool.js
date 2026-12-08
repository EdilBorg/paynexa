const { Pool } = require('pg');
const { databaseUrl, nodeEnv, databaseSslMode } = require('../config/env');

function buildSslConfig(sslMode) {
  if (sslMode === 'disable') return undefined;
  if (sslMode === 'allow' || sslMode === 'prefer') {
    return { rejectUnauthorized: false };
  }
  if (sslMode === 'require') {
    return { rejectUnauthorized: true };
  }
  if (sslMode === 'verify-ca') {
    return { rejectUnauthorized: true, checkServerIdentity: () => undefined };
  }
  if (sslMode === 'verify-full') {
    return { rejectUnauthorized: true };
  }
  return undefined;
}

const pool = new Pool({
  connectionString: databaseUrl || undefined,
  ssl: buildSslConfig(databaseSslMode),
  max: 10,
  idleTimeoutMillis: 30_000
});

module.exports = pool;
