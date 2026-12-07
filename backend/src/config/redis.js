const IORedis = require('ioredis');

const redisUrl = process.env.REDIS_URL || '';
const redisPrefix = process.env.REDIS_PREFIX || 'paynexa';
const redisTaskTtlSeconds = Number.parseInt(process.env.REDIS_TASK_TTL_SECONDS || '86400', 10);
const redisLeaseMs = Number.parseInt(process.env.REDIS_TASK_LEASE_MS || '30000', 10);
const redisRetryBaseMs = Number.parseInt(process.env.REDIS_RETRY_BASE_MS || '1000', 10);
const redisTaskRecoveryIntervalMs = Number.parseInt(process.env.REDIS_TASK_RECOVERY_INTERVAL_MS || '5000', 10);
const redisLockLeaseMs = Number.parseInt(process.env.REDIS_LOCK_LEASE_MS || '5000', 10);
const redisLockRenewMs = Number.parseInt(process.env.REDIS_LOCK_RENEW_MS || String(Math.max(1000, Math.floor(redisLockLeaseMs / 3))), 10);
const redisCleanupBatchSize = Number.parseInt(process.env.REDIS_CLEANUP_BATCH_SIZE || '100', 10);

function redisConnectionOptions() {
  if (!redisUrl) throw new Error('REDIS_URL é obrigatória para o adapter Redis.');
  const options = { maxRetriesPerRequest: null, enableReadyCheck: true };
  if (process.env.REDIS_TLS === 'true') options.tls = {};
  if (process.env.REDIS_USERNAME) options.username = process.env.REDIS_USERNAME;
  if (process.env.REDIS_PASSWORD) options.password = process.env.REDIS_PASSWORD;
  return options;
}

function createRedisConnection() { return new IORedis(redisUrl, redisConnectionOptions()); }

module.exports = { redisUrl, redisPrefix, redisTaskTtlSeconds, redisLeaseMs, redisRetryBaseMs, redisTaskRecoveryIntervalMs, redisLockLeaseMs, redisLockRenewMs, redisCleanupBatchSize, redisConnectionOptions, createRedisConnection };
