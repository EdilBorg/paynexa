const { createApp } = require('./app');
const pool = require('./db/pool');
const { port, nodeEnv, databaseUrl, databaseSslMode } = require('./config/env');
const { verifyProductionPersistence, verifyDatabaseSchema } = require('./db/readiness');
const { createRedisDeviceTaskQueue } = require('./services/redisDeviceTaskQueue');

let server = null;
let queue = null;

async function start() {
  if (nodeEnv === 'production') {
    const app = require('./app');
    queue = app.locals.deviceTaskQueue || null;
    await verifyProductionPersistence({
      nodeEnv,
      databaseUrl,
      redisUrl: process.env.REDIS_URL,
      databaseSslMode,
      pool,
      redisHealth: queue?.health ? () => queue.health() : null
    });
    server = app.listen(port, () => {
      console.log(`Paynexa backend disponível em http://localhost:${port}`);
    });
    return;
  }

  if (databaseUrl) {
    await verifyDatabaseSchema(pool);
  }
  const app = process.env.REDIS_URL
    ? createApp({ deviceTaskQueue: (queue = createRedisDeviceTaskQueue()) })
    : require('./app');
  server = app.listen(port, () => {
    console.log(`Paynexa backend disponível em http://localhost:${port}`);
  });
}

async function shutdown() {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (queue?.close) {
    await queue.close().catch(() => undefined);
  }
  await pool.end().catch(() => undefined);
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

start().catch(async (error) => {
  console.error('Falha ao iniciar servidor Paynexa:', error.message);
  if (queue?.close) await queue.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(1);
});
