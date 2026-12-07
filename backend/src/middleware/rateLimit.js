function loginRateLimit({ windowMs = 15 * 60 * 1000, max = 10 } = {}) {
  const attempts = new Map();
  return (request, response, next) => {
    const email = typeof request.body?.email === 'string' ? request.body.email.toLowerCase().trim() : '';
    const key = `${request.ip}:${email}`;
    const now = Date.now();
    const recent = (attempts.get(key) || []).filter((time) => now - time < windowMs);
    if (recent.length >= max) return response.status(429).json({ error: 'Demasiadas tentativas. Tente novamente mais tarde.' });
    recent.push(now);
    attempts.set(key, recent);
    return next();
  };
}

module.exports = { loginRateLimit };
