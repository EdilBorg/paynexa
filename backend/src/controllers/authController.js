const { hashPassword, verifyPassword } = require('../security/password');
const { createSession, setSessionCookie, clearSessionCookie } = require('../security/session');
const { validateRegistration } = require('../security/validation');

function controller({ userRepository, auditRepository }) {
  return {
    async register(request, response, next) {
      let values;
      try {
        values = validateRegistration(request.body);
      } catch (error) {
        error.statusCode = 400;
        error.message = error.message || 'Dados de registo inválidos.';
        return next(error);
      }
      try {
        const passwordHash = await hashPassword(values.password);
        const user = typeof userRepository.createWithAudit === 'function'
          ? await userRepository.createWithAudit({
            name: values.name,
            email: values.email,
            passwordHash,
            audit: { actorUserId: 'SELF', targetUserId: 'SELF', action: 'REGISTER', entityType: 'USER' }
          })
          : await (async () => {
            const created = await userRepository.create({ name: values.name, email: values.email, passwordHash });
            await auditRepository.record({ actorUserId: created.id, targetUserId: created.id, action: 'REGISTER', entityType: 'USER' });
            return created;
          })();
        return response.status(201).json({ user: publicUser(user) });
      } catch (error) {
        return next(error);
      }
    },
    async login(request, response, next) {
      try {
        const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : '';
        const password = typeof request.body?.password === 'string' ? request.body.password : '';
        const user = await userRepository.findByEmail(email);
        const valid = user ? await verifyPassword(password, user.password_hash) : false;
        if (!valid) return response.status(401).json({ error: 'Email ou palavra-passe inválidos.' });
        setSessionCookie(response, createSession(user));
        return response.status(200).json({ user: publicUser(user) });
      } catch (error) {
        return next(error);
      }
    },
    async logout(request, response, next) {
      try {
        await userRepository.incrementTokenVersion(request.user.id);
        clearSessionCookie(response);
        return response.status(204).send();
      } catch (error) {
        return next(error);
      }
    },
    me(request, response) {
      return response.status(200).json({ user: publicUser(request.user) });
    }
  };
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    created_at: user.created_at,
    updated_at: user.updated_at
  };
}

module.exports = controller;
