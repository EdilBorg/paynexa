const test = require('node:test');
const assert = require('node:assert/strict');
const { validateTransaction } = require('../src/security/validation');
const { canTransition, assertTransition } = require('../src/domain/transactionStates');
const { createFirstAdmin } = require('../src/cli/bootstrapAdmin');

test('metadata rejeita campos temporários em qualquer profundidade', () => {
  for (const metadata of [
    { nested: { N: 'temporary' } },
    { list: [{ settings: { s: true } }] },
    { deep: { deeper: { O1: 1 } } },
    { O2: { value: 'temporary' } }
  ]) {
    assert.throws(
      () => validateTransaction({ reference: 'R-1', amount: 10, currency: 'MZN', metadata }),
      /temporários/
    );
  }
});

test('metadata rejeita profundidade, tamanho e chaves desconhecidas da operação', () => {
  assert.throws(
    () => validateTransaction({ reference: 'R-1', amount: 10, currency: 'MZN', metadata: [] }),
    /Metadata inválida/
  );
  assert.throws(
    () => validateTransaction({ reference: 'R-1', amount: 10, currency: 'MZN', metadata: { a: { b: { c: { d: { e: { f: 1 } } } } } } }),
    /profundidade/
  );
  assert.throws(
    () => validateTransaction({ reference: 'R-1', amount: 10, currency: 'MZN', metadata: Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`key-${index}`, index])) }),
    /chaves/
  );
  assert.throws(
    () => validateTransaction({ reference: 'R-1', amount: 10, currency: 'MZN', N: 'temporary' }),
    /temporários/
  );
  assert.deepEqual(
    validateTransaction({ reference: 'R-1', amount: 10, currency: 'MZN', metadata: { note: 'safe', items: [1, true, null] } }).metadata,
    { note: 'safe', items: [1, true, null] }
  );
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
    async create(values) {
      const user = { id: `admin-${users.length + 1}`, ...values };
      users.push(user);
      return user;
    }
  };
  const auditRepository = { async record(entry) { audits.push(entry); } };

  const created = await createFirstAdmin({
    userRepository,
    auditRepository,
    name: 'First Admin',
    email: 'admin@example.com',
    password: 'correct horse battery staple'
  });
  assert.equal(created.role, 'ADMIN');
  assert.equal(created.status, 'ACTIVE');
  assert.equal(audits[0].action, 'BOOTSTRAP_ADMIN');
  assert.doesNotMatch(JSON.stringify(audits), /password|cookie|session|temporary/i);
  await assert.rejects(
    () => createFirstAdmin({ userRepository, auditRepository, name: 'Second', email: 'second@example.com', password: 'another correct password' }),
    /Já existe/
  );
  assert.equal(users.length, 1);
});
