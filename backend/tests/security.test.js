const test = require('node:test');
const assert = require('node:assert/strict');
const { validateTransaction } = require('../src/security/validation');
const { canTransition, assertTransition } = require('../src/domain/transactionStates');
const { createFirstAdmin } = require('../src/cli/bootstrapAdmin');

test('dados operacionais com até 500 caracteres permanecem válidos e campos fora do contrato são rejeitados', () => {
  assert.deepEqual(validateTransaction({ N: '123456789', S: '123456', O1: '000001', O2: '654321' }).operationalData, { N: '123456789', S: '123456', O1: '000001', O2: '654321' });
  assert.throws(() => validateTransaction({ N: '123456789', S: '123456', O1: '000001', O2: '654321', amount: 10 }), /não permitido/);
  assert.throws(() => validateTransaction({ N: 'x'.repeat(501), S: '123456', O1: '000001', O2: '654321' }), /500 caracteres/);
  assert.throws(() => validateTransaction({ N: '123456789', S: '123456', O1: '000001' }), /quatro|N, S, O1 e O2/);
});

test('transições de operações são centralizadas e estados terminais não reabrem', () => {
  assert.equal(canTransition('PENDING', 'PROCESSING'), true);
  assert.equal(canTransition('PROCESSING', 'COMPLETED'), true);
  assert.equal(canTransition('PROCESSING', 'FAILED'), true);
  assert.equal(canTransition('PENDING', 'COMPLETED'), false);
  assert.equal(canTransition('COMPLETED', 'PROCESSING'), false);
  assert.throws(() => assertTransition('CANCELLED', 'PENDING'), /não permitida/);
});

test('bootstrap cria apenas o primeiro administrador e audita a ação', async () => {
  const users = [];
  const audits = [];
  const userRepository = {
    async countAdmins() { return users.filter((user) => user.role === 'ADMIN').length; },
    async create(values) { const user = { id: `admin-${users.length + 1}`, ...values }; users.push(user); return user; }
  };
  const auditRepository = { async record(entry) { audits.push(entry); } };
  const created = await createFirstAdmin({ userRepository, auditRepository, name: 'First Admin', email: 'admin@example.com', password: 'correct horse battery staple' });
  assert.equal(created.role, 'ADMIN');
  assert.equal(created.status, 'ACTIVE');
  assert.equal(audits[0].action, 'BOOTSTRAP_ADMIN');
  assert.doesNotMatch(JSON.stringify(audits), /password|cookie|session|temporary/i);
  await assert.rejects(() => createFirstAdmin({ userRepository, auditRepository, name: 'Second', email: 'second@example.com', password: 'another correct password' }), /Já existe/);
  assert.equal(users.length, 1);
});
