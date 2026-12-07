const { parseSession, readCookie } = require('../security/session');

function authenticate(userRepository) {
  return async (request, response, next) => {
    try {
      const session = parseSession(readCookie(request));
      if (!session) return response.status(401).json({ error: 'Autenticação necessária.' });
      request.sessionToken = readCookie(request);
      const user = await userRepository.findByIdForSession(session.id, session.v);
      if (!user) return response.status(401).json({ error: 'Sessão inválida.' });
      request.user = user;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function requireActive(request, response, next) {
  if (request.user.status !== 'ACTIVE') {
    return response.status(403).json({ error: 'A conta não está ativa.' });
  }
  return next();
}

function requireAdmin(request, response, next) {
  if (request.user.role !== 'ADMIN' || request.user.status !== 'ACTIVE') {
    return response.status(403).json({ error: 'Acesso administrativo necessário.' });
  }
  return next();
}

module.exports = { authenticate, requireActive, requireAdmin };
