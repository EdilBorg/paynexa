function apiRateLimit({ windowMs = 60 * 1000, max = 60 } = {}) {
  const requests = new Map();
  return (request, response, next) => {
    const now = Date.now();
    const buckets = [`key:${request.apiKeyId || 'unknown'}`, `ip:${request.ip}`];
    const recentBuckets = buckets.map((bucket) => [bucket, (requests.get(bucket) || []).filter((timestamp) => now - timestamp < windowMs)]);
    if (recentBuckets.some(([, recent]) => recent.length >= max)) return response.status(429).json({ error: 'Limite de requisições excedido. Tente novamente mais tarde.' });
    recentBuckets.forEach(([bucket, recent]) => { recent.push(now); requests.set(bucket, recent); });
    return next();
  };
}

module.exports = { apiRateLimit };
