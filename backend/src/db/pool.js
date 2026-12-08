const { Pool } = require('pg');
const { databaseUrl } = require('../config/env');

const pool = new Pool({
  connectionString: databaseUrl || undefined,
  max: 10,
  idleTimeoutMillis: 30_000
});

module.exports = pool;
