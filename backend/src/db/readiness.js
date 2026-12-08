const REQUIRED_TABLES = Object.freeze([
  'schema_migrations',
  'users',
  'user_settings',
  'api_keys',
  'devices',
  'transactions',
  'transaction_events',
  'transaction_attempts',
  'audit_logs',
  'integration_operations',
  'integration_operation_requests',
  'integration_operation_deliveries',
  'integration_operation_events',
  'integration_operation_attempts',
  'integration_delivery_outbox',
  'integration_operation_cleanup'
]);

async function verifyDatabaseSchema(pool, requiredTables = REQUIRED_TABLES) {
  await pool.query('SELECT 1');
  const result = await pool.query(
    `SELECT tablename
     FROM pg_tables
     WHERE schemaname = ANY (current_schemas(false))
       AND tablename = ANY ($1::text[])`,
    [requiredTables]
  );
  const existing = new Set(result.rows.map((row) => row.tablename));
  const missing = requiredTables.filter((table) => !existing.has(table));
  if (missing.length > 0) {
    throw new Error(`Esquema PostgreSQL incompleto. Tabelas em falta: ${missing.join(', ')}. Execute as migrações antes de iniciar.`);
  }
}

async function verifyProductionPersistence({
  nodeEnv = process.env.NODE_ENV,
  databaseUrl = process.env.DATABASE_URL,
  redisUrl = process.env.REDIS_URL,
  databaseSslMode = process.env.DATABASE_SSL_MODE,
  pool,
  redisHealth
} = {}) {
  if (nodeEnv !== 'production') return;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL é obrigatória em ambiente de produção.');
  }
  if (!redisUrl) {
    throw new Error('REDIS_URL é obrigatória em ambiente de produção.');
  }
  if (!databaseSslMode) {
    throw new Error('DATABASE_SSL_MODE é obrigatória em ambiente de produção.');
  }
  const SSL_MODES = ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'];
  if (!SSL_MODES.includes(databaseSslMode)) {
    throw new Error(`DATABASE_SSL_MODE inválida: ${databaseSslMode}. Valores permitidos: ${SSL_MODES.join(', ')}`);
  }
  await verifyDatabaseSchema(pool);
  if (typeof redisHealth !== 'function' || !(await redisHealth())) {
    throw new Error('Redis indisponível no arranque em produção.');
  }
}

module.exports = { REQUIRED_TABLES, verifyDatabaseSchema, verifyProductionPersistence };
