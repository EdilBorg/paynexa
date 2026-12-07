const { createRedisDeviceTaskQueue } = require('../services/redisDeviceTaskQueue');
const { redisTaskRecoveryIntervalMs = 5000 } = require('../config/redis');

function startDeviceTaskWorker({ queue = createRedisDeviceTaskQueue(), intervalMs = redisTaskRecoveryIntervalMs } = {}) {
  let running = true;
  const inFlight = new Set();
  const recover = async () => {
    if (!running) return;
    const current = queue.recoverExpired();
    inFlight.add(current);
    try { await current; } finally { inFlight.delete(current); }
  };
  const timer = setInterval(() => { recover().catch(() => undefined); }, intervalMs);
  const ready = recover();
  return { ready, stop: async () => { running = false; clearInterval(timer); await Promise.allSettled([...inFlight]); await queue.close(); } };
}

if (require.main === module) {
  const worker = startDeviceTaskWorker();
  worker.ready.catch((error) => { console.error('Device task worker indisponível:', error.message); process.exitCode = 1; });
  const shutdown = () => worker.stop().finally(() => process.exit(0));
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
}

module.exports = { startDeviceTaskWorker };
