const { Pool } = require('pg');
const { databaseUrl, nodeEnv } = require('../config/env');

const pool = new Pool({
  connectionString: databaseUrl || undefined,
  ssl: nodeEnv === 'production' ? { rejectUnauthorized: true } : undefined,
  max: 10,
  idleTimeoutMillis: 30_000
});

module.exports = pool;
