const { verifyCsrfToken } = require('../security/csrf');

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function requestOrigin(request) {
  const value = request.get('origin') || request.get('referer');
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}

function isAllowedOrigin(request) {
  const origin = requestOrigin(request);
  if (origin === null) return true;
  const configured = process.env.APP_ORIGIN;
  const expected = configured || `${request.protocol}://${request.get('host')}`;
  return origin === expected;
}

function originProtection(request, response, next) {
  if (!MUTATING_METHODS.has(request.method)) return next();
  if (!isAllowedOrigin(request)) return response.status(403).json({ error: 'Origem não autorizada.' });
  return next();
}

function csrfProtection(request, response, next) {
  if (!MUTATING_METHODS.has(request.method)) return next();
  if (!isAllowedOrigin(request)) return response.status(403).json({ error: 'Origem não autorizada.' });
  if (!request.user) return next();
  const token = request.get('x-csrf-token');
  if (!verifyCsrfToken(request.sessionToken, token)) {
    return response.status(403).json({ error: 'Token CSRF inválido.' });
  }
  return next();
}

function csrfProtectionWithAudit(auditRepository) {
  return async (request, response, next) => {
    if (!MUTATING_METHODS.has(request.method)) return next();
    if (!isAllowedOrigin(request)) return response.status(403).json({ error: 'Origem não autorizada.' });
    if (!request.user) return next();
    if (verifyCsrfToken(request.sessionToken, request.get('x-csrf-token'))) return next();
    try {
      await auditRepository.record({ actorUserId: request.user.id, targetUserId: request.user.id, action: 'TRANSACTION_REJECTED', entityType: 'TRANSACTION', details: { reasonCode: 'CSRF_INVALID' } });
    } catch { /* A rejeição de segurança mantém-se mesmo sem persistência de auditoria. */ }
    return response.status(403).json({ error: 'Token CSRF inválido.' });
  };
}

module.exports = { csrfProtection, csrfProtectionWithAudit, originProtection, isAllowedOrigin };
