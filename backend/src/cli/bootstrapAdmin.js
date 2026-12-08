const { hashPassword } = require('../security/password');
const { validateRegistration } = require('../security/validation');
const userRepositoryFactory = require('../repositories/userRepository');
const auditRepositoryFactory = require('../repositories/auditRepository');
const pool = require('../db/pool');

async function createFirstAdmin({ userRepository, auditRepository, name, email, password }) {
  const count = await userRepository.countAdmins();
  if (count > 0) {
    const error = new Error('Já existe um administrador.');
    error.statusCode = 409;
    throw error;
  }
  const values = validateRegistration({ name, email, password });
  const passwordHash = await hashPassword(values.password);
  const user = typeof userRepository.createWithAudit === 'function'
    ? await userRepository.createWithAudit({
      name: values.name,
      email: values.email,
      passwordHash,
      role: 'ADMIN',
      status: 'ACTIVE',
      audit: {
        actorUserId: null,
        targetUserId: 'SELF',
        action: 'BOOTSTRAP_ADMIN',
        entityType: 'USER',
        entityId: 'SELF'
      }
    })
    : await (async () => {
      const created = await userRepository.create({
        name: values.name,
        email: values.email,
        passwordHash,
        role: 'ADMIN',
        status: 'ACTIVE'
      });
      await auditRepository.record({
        actorUserId: null,
        targetUserId: created.id,
        action: 'BOOTSTRAP_ADMIN',
        entityType: 'USER',
        entityId: created.id
      });
      return created;
    })();
  return user;
}

async function run() {
  const { PAYNEXA_ADMIN_NAME: name, PAYNEXA_ADMIN_EMAIL: email, PAYNEXA_ADMIN_PASSWORD: password } = process.env;
  if (!name || !email || !password) throw new Error('Defina PAYNEXA_ADMIN_NAME, PAYNEXA_ADMIN_EMAIL e PAYNEXA_ADMIN_PASSWORD.');
  const userRepository = userRepositoryFactory();
  const auditRepository = auditRepositoryFactory();
  const user = await createFirstAdmin({ userRepository, auditRepository, name, email, password });
  console.log(`Administrador criado: ${user.email}`);
}

if (require.main === module) {
  run()
    .then(() => pool.end())
    .catch(async (error) => {
      console.error('Falha no bootstrap administrativo:', error.message);
      await pool.end();
      process.exitCode = 1;
    });
}

module.exports = { createFirstAdmin, run };
