const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { encryptOperationalData } = require('../src/security/operationalDataCrypto');

process.env.OPERATIONS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeRepositories() {
  const users = new Map();
  const audits = [];
  const historyEvents = [];
  const transactions = [
    { id: 'tx-1', merchant_id: 'merchant-1', reference: 'M1', amount: '10.00', currency: 'MZN', status: 'PENDING' },
    { id: 'tx-2', merchant_id: 'merchant-2', reference: 'M2', amount: '20.00', currency: 'MZN', status: 'PENDING' }
  ];
  let nextId = 1;
  return {
    users,
    transactions,
    userRepository: {
      async create({ name, email, passwordHash }) {
        const user = { id: `user-${nextId++}`, name, email, password_hash: passwordHash, role: 'MERCHANT', status: 'PENDING', token_version: 0 };
        users.set(user.id, user);
        return user;
      },
      async countAdmins() { return [...users.values()].filter((user) => user.role === 'ADMIN').length; },
      async findByEmail(email) { return [...users.values()].find((user) => user.email === email) || null; },
      async findByIdForSession(id, version) {
        const user = users.get(id);
        return user && user.token_version === version ? user : null;
      },
      async incrementTokenVersion(id) { users.get(id).token_version += 1; },
      async list() { return [...users.values()].map(publicUser); },
      async updateStatus(id, status) {
        const user = users.get(id);
        if (!user) return null;
        user.status = status;
        return publicUser(user);
      }
    },
    transactionRepository: {
      async listForUser(user) {
        return user.role === 'ADMIN' ? transactions : transactions.filter((item) => item.merchant_id === user.id);
      },
      async create({ merchantId, operationalData = null, operationalDataFingerprint = null, ...values }) {
        const transaction = { id: `tx-${transactions.length + 1}`, merchant_id: merchantId, status: 'PENDING', idempotency_key: values.idempotencyKey, operational_data_encrypted: operationalData ? encryptOperationalData(operationalData) : null, operational_data_fingerprint: operationalDataFingerprint, operational_data_deleted_at: null, ...values };
        transactions.push(transaction);
        return transaction;
      },
      async findByIdempotencyKey(merchantId, key) {
        return transactions.find((item) => item.merchant_id === merchantId && item.idempotency_key === key) || null;
      },
      async updateForUser(id, user, { status }, expectedStatus) {
        const transaction = transactions.find((item) => item.id === id && (user.role === 'ADMIN' || item.merchant_id === user.id));
        if (!transaction || transaction.status !== expectedStatus) return null;
        transaction.status = status;
        return transaction;
      },
      async findForUser(id, user) {
        return transactions.find((item) => item.id === id && (user.role === 'ADMIN' || item.merchant_id === user.id)) || null;
      },
      async findOperationalDataForOwner(id, user) {
        return transactions.find((item) => item.id === id && item.merchant_id === user.id) || null;
      },
      async deleteOperationalDataForOwner(id, user) {
        const transaction = transactions.find((item) => item.id === id && item.merchant_id === user.id && item.operational_data_encrypted);
        if (!transaction) return null;
        transaction.operational_data_encrypted = null; transaction.operational_data_fingerprint = null; transaction.operational_data_deleted_at = new Date().toISOString();
        return { id, operational_data_deleted_at: transaction.operational_data_deleted_at };
      }
    },
    auditRepository: { async record(entry) { audits.push(entry); } },
    historyRepository: { async recordEvent(event) { historyEvents.push(event); }, async listForOperation() { return []; }, async listAttempts() { return []; } },
    audits,
    historyEvents
  };
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role, status: user.status };
}

async function setup() {
  const repositories = makeRepositories();
  const server = createApp(repositories).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { ...repositories, baseUrl, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function request(baseUrl, path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) }
  });
  const body = response.status === 204 ? null : await response.json();
  return { response, body, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function register(context, name, email) {
  return request(context.baseUrl, '/api/auth/register', {
    method: 'POST', body: JSON.stringify({ name, email, password: 'correct horse battery staple' })
  });
}

async function login(context, email, password = 'correct horse battery staple') {
  return request(context.baseUrl, '/api/auth/login', {
    method: 'POST', body: JSON.stringify({ email, password })
  });
}

async function csrf(context, cookie) {
  return request(context.baseUrl, '/api/auth/csrf', { headers: { cookie } });
}

test('registo cria conta PENDING sem expor a palavra-passe', async (t) => {
  const context = await setup(); t.after(context.close);
  const result = await register(context, 'Merchant One', 'one@example.com');
  assert.equal(result.response.status, 201);
  assert.equal(result.body.user.status, 'PENDING');
  assert.equal(result.body.user.role, 'MERCHANT');
  assert.equal('password' in result.body.user, false);
});

test('produção sem Redis configurado fica degradada', async (t) => {
  const previous = process.env.NODE_ENV;
  delete process.env.REDIS_URL;
  process.env.NODE_ENV = 'production';
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { process.env.NODE_ENV = previous; return new Promise((resolve) => server.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/health`);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).redis, 'unavailable');
});

test('login correto cria sessão e logout invalida-a', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'one@example.com');
  const user = [...context.users.values()][0]; user.status = 'ACTIVE';
  const loggedIn = await login(context, 'one@example.com');
  assert.equal(loggedIn.response.status, 200);
  assert.equal((await request(context.baseUrl, '/api/auth/me', { headers: { cookie: loggedIn.cookie } })).response.status, 200);
  const token = (await csrf(context, loggedIn.cookie)).body.csrfToken;
  assert.equal((await request(context.baseUrl, '/api/auth/logout', { method: 'POST', headers: { cookie: loggedIn.cookie, 'x-csrf-token': token } })).response.status, 204);
  assert.equal((await request(context.baseUrl, '/api/auth/me', { headers: { cookie: loggedIn.cookie } })).response.status, 401);
});

test('palavra-passe incorreta e acesso sem autenticação são rejeitados', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'one@example.com');
  assert.equal((await login(context, 'one@example.com', 'wrong password')).response.status, 401);
  assert.equal((await request(context.baseUrl, '/api/transactions')).response.status, 401);
});

test('contas PENDING e SUSPENDED não acedem às operações', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'one@example.com');
  let loggedIn = await login(context, 'one@example.com');
  assert.equal((await request(context.baseUrl, '/api/transactions', { headers: { cookie: loggedIn.cookie } })).response.status, 403);
  const user = [...context.users.values()][0]; user.status = 'SUSPENDED';
  loggedIn = await login(context, 'one@example.com');
  assert.equal((await request(context.baseUrl, '/api/transactions', { headers: { cookie: loggedIn.cookie } })).response.status, 403);
});

test('admin acede globalmente e merchant não acede à administração', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Admin', 'admin@example.com'); await register(context, 'Merchant One', 'one@example.com');
  const [admin, merchant] = [...context.users.values()];
  admin.role = 'ADMIN'; admin.status = 'ACTIVE'; merchant.status = 'ACTIVE';
  const adminLogin = await login(context, admin.email);
  const adminCsrf = (await csrf(context, adminLogin.cookie)).body.csrfToken;
  assert.equal((await request(context.baseUrl, '/api/users', { headers: { cookie: adminLogin.cookie } })).response.status, 200);
  const approve = await request(context.baseUrl, `/api/users/${merchant.id}/status`, {
    method: 'PATCH', headers: { cookie: adminLogin.cookie, 'x-csrf-token': adminCsrf }, body: JSON.stringify({ status: 'ACTIVE' })
  });
  assert.equal(approve.response.status, 200);
  const merchantLogin = await login(context, merchant.email);
  assert.equal((await request(context.baseUrl, '/api/users', { headers: { cookie: merchantLogin.cookie } })).response.status, 403);
  assert.equal((await request(context.baseUrl, `/api/users/${admin.id}/status`, {
    method: 'PATCH', headers: { cookie: merchantLogin.cookie }, body: JSON.stringify({ status: 'SUSPENDED' })
  })).response.status, 403);
});

test('merchant só consulta os próprios dados e não altera o próprio role', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'one@example.com'); await register(context, 'Merchant Two', 'two@example.com');
  const [one, two] = [...context.users.values()]; one.status = 'ACTIVE'; two.status = 'ACTIVE';
  context.transactions[0].merchant_id = one.id;
  context.transactions[1].merchant_id = two.id;
  const loginOne = await login(context, one.email);
  const csrfToken = (await csrf(context, loginOne.cookie)).body.csrfToken;
  const ownTransactions = await request(context.baseUrl, '/api/transactions', { headers: { cookie: loginOne.cookie } });
  assert.equal(ownTransactions.response.status, 200);
  assert.deepEqual(ownTransactions.body.transactions.map((item) => item.merchant_id), [one.id]);
  const changeRole = await request(context.baseUrl, '/api/users/me', {
    method: 'PATCH', headers: { cookie: loginOne.cookie, 'x-csrf-token': csrfToken }, body: JSON.stringify({ role: 'ADMIN' })
  });
  assert.equal(changeRole.response.status, 403);
  assert.equal(one.role, 'MERCHANT');
  const operationalMetadata = await request(context.baseUrl, '/api/transactions', {
    method: 'POST', headers: { cookie: loginOne.cookie, 'x-csrf-token': csrfToken, 'idempotency-key': 'temporary-1' },
    body: JSON.stringify({ reference: 'N-1', amount: 10, currency: 'MZN', metadata: { N: 'temporary' } })
  });
  assert.equal(operationalMetadata.response.status, 201);
});

test('mutations autenticadas exigem CSRF válido e aceitam o token da sessão', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'one@example.com');
  const user = [...context.users.values()][0]; user.status = 'ACTIVE';
  const loggedIn = await login(context, user.email);
  const tokenResponse = await csrf(context, loggedIn.cookie);
  assert.equal(tokenResponse.response.status, 200);
  assert.equal(typeof tokenResponse.body.csrfToken, 'string');
  const withoutToken = await request(context.baseUrl, '/api/transactions', {
    method: 'POST', headers: { cookie: loggedIn.cookie },
    body: JSON.stringify({ reference: 'csrf-1', amount: 10, currency: 'MZN' })
  });
  assert.equal(withoutToken.response.status, 403);
  const valid = await request(context.baseUrl, '/api/transactions', {
    method: 'POST', headers: { cookie: loggedIn.cookie, 'x-csrf-token': tokenResponse.body.csrfToken, 'idempotency-key': 'csrf-2' },
    body: JSON.stringify({ reference: 'csrf-2', amount: 10, currency: 'MZN' })
  });
  assert.equal(valid.response.status, 201);
  assert.equal(context.audits.at(-1).action, 'TRANSACTION_RECEIVED');
  const replay = await request(context.baseUrl, '/api/transactions', {
    method: 'POST', headers: { cookie: loggedIn.cookie, 'x-csrf-token': tokenResponse.body.csrfToken, 'idempotency-key': 'csrf-2' },
    body: JSON.stringify({ reference: 'csrf-2', amount: 10, currency: 'MZN' })
  });
  assert.equal(replay.response.status, 200);
  const conflict = await request(context.baseUrl, '/api/transactions', {
    method: 'POST', headers: { cookie: loggedIn.cookie, 'x-csrf-token': tokenResponse.body.csrfToken, 'idempotency-key': 'csrf-2' },
    body: JSON.stringify({ reference: 'csrf-2', amount: 11, currency: 'MZN' })
  });
  assert.equal(conflict.response.status, 409);
});

test('origem não autorizada também é rejeitada no registo público', async (t) => {
  const context = await setup(); t.after(context.close);
  const result = await request(context.baseUrl, '/api/auth/register', {
    method: 'POST', headers: { origin: 'https://attacker.example' },
    body: JSON.stringify({ name: 'Merchant One', email: 'one@example.com', password: 'correct horse battery staple' })
  });
  assert.equal(result.response.status, 403);
});

test('origem não autorizada é rejeitada e alterações de estado são auditadas', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'one@example.com');
  const user = [...context.users.values()][0]; user.status = 'ACTIVE';
  const loggedIn = await login(context, user.email);
  const tokenResponse = await csrf(context, loggedIn.cookie);
  const forbiddenOrigin = await request(context.baseUrl, '/api/transactions', {
    method: 'POST', headers: { cookie: loggedIn.cookie, 'x-csrf-token': tokenResponse.body.csrfToken, origin: 'https://attacker.example' },
    body: JSON.stringify({ reference: 'csrf-origin', amount: 10, currency: 'MZN' })
  });
  assert.equal(forbiddenOrigin.response.status, 403);
  const created = await request(context.baseUrl, '/api/transactions', {
    method: 'POST', headers: { cookie: loggedIn.cookie, 'x-csrf-token': tokenResponse.body.csrfToken, 'idempotency-key': 'state-1' },
    body: JSON.stringify({ reference: 'state-1', amount: 10, currency: 'MZN' })
  });
  const changed = await request(context.baseUrl, `/api/transactions/${created.body.transaction.id}`, {
    method: 'PATCH', headers: { cookie: loggedIn.cookie, 'x-csrf-token': tokenResponse.body.csrfToken },
    body: JSON.stringify({ status: 'PROCESSING' })
  });
  assert.equal(changed.response.status, 200);
  assert.equal(context.audits.at(-1).action, 'TRANSACTION_STATUS_PROCESSING');
  const completed = await request(context.baseUrl, `/api/transactions/${created.body.transaction.id}`, {
    method: 'PATCH', headers: { cookie: loggedIn.cookie, 'x-csrf-token': tokenResponse.body.csrfToken },
    body: JSON.stringify({ status: 'COMPLETED' })
  });
  assert.equal(completed.response.status, 200);
  const invalid = await request(context.baseUrl, `/api/transactions/${created.body.transaction.id}`, {
    method: 'PATCH', headers: { cookie: loggedIn.cookie, 'x-csrf-token': tokenResponse.body.csrfToken },
    body: JSON.stringify({ status: 'PENDING' })
  });
  assert.equal(invalid.response.status, 400);
});

test('receção válida audita apenas dados seguros e começa em PENDING', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'intake-valid@example.com');
  const user = [...context.users.values()][0]; user.status = 'ACTIVE';
  const loggedIn = await login(context, user.email); const csrfToken = (await csrf(context, loggedIn.cookie)).body.csrfToken;
  const result = await request(context.baseUrl, '/api/transactions', { method: 'POST', headers: { cookie: loggedIn.cookie, 'x-csrf-token': csrfToken, 'idempotency-key': 'intake-valid' }, body: JSON.stringify({ reference: 'SAFE-001', amount: 42.5, currency: 'MZN', metadata: { channel: 'api' } }) });
  assert.equal(result.response.status, 201); assert.equal(result.body.transaction.status, 'PENDING');
  assert.equal('metadata' in result.body.transaction, false); assert.equal('merchant_id' in result.body.transaction, false);
  assert.equal(context.audits.at(-1).action, 'TRANSACTION_RECEIVED'); assert.equal(context.historyEvents.at(-1).eventType, 'RECEIVED');
  assert.doesNotMatch(JSON.stringify(context.audits), /SAFE-001|42\.5|MZN|channel|password|token/i);
});

test('dados operacionais são isolados, consultáveis, persistentes até à eliminação e ausentes do dashboard', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'operational-one@example.com'); await register(context, 'Merchant Two', 'operational-two@example.com');
  const [one, two] = [...context.users.values()]; one.status = 'ACTIVE'; two.status = 'ACTIVE';
  const oneLogin = await login(context, one.email); const oneCsrf = (await csrf(context, oneLogin.cookie)).body.csrfToken;
  const body = { reference: 'OPS-001', amount: 25, currency: 'MZN', N: '012345678', S: '000001', O1: '123456', O2: '654321' };
  const created = await request(context.baseUrl, '/api/transactions', { method: 'POST', headers: { cookie: oneLogin.cookie, 'x-csrf-token': oneCsrf, 'idempotency-key': 'ops-001' }, body: JSON.stringify(body) });
  assert.equal(created.response.status, 201); assert.equal('N' in created.body.transaction, false);
  const operationId = created.body.transaction.id;
  await request(context.baseUrl, `/api/transactions/${operationId}`, { method: 'PATCH', headers: { cookie: oneLogin.cookie, 'x-csrf-token': oneCsrf }, body: JSON.stringify({ status: 'PROCESSING' }) });
  await request(context.baseUrl, `/api/transactions/${operationId}`, { method: 'PATCH', headers: { cookie: oneLogin.cookie, 'x-csrf-token': oneCsrf }, body: JSON.stringify({ status: 'COMPLETED' }) });
  const ownDetails = await request(context.baseUrl, `/api/transactions/${operationId}`, { headers: { cookie: oneLogin.cookie } });
  assert.deepEqual(ownDetails.body.transaction.operationalData, body && { N: body.N, S: body.S, O1: body.O1, O2: body.O2 });
  assert.equal(ownDetails.body.transaction.status, 'COMPLETED');
  const twoLogin = await login(context, two.email);
  assert.equal((await request(context.baseUrl, `/api/transactions/${operationId}/operational-data`, { headers: { cookie: twoLogin.cookie } })).response.status, 404);
  const dashboard = await request(context.baseUrl, '/api/dashboard/operations', { headers: { cookie: oneLogin.cookie } });
  assert.equal(JSON.stringify(dashboard.body).includes('012345678'), false);
  const deleted = await request(context.baseUrl, `/api/transactions/${operationId}/operational-data`, { method: 'DELETE', headers: { cookie: oneLogin.cookie, 'x-csrf-token': oneCsrf } });
  assert.equal(deleted.response.status, 200); assert.equal(deleted.body.deleted, true);
  const afterDelete = await request(context.baseUrl, `/api/transactions/${operationId}`, { headers: { cookie: oneLogin.cookie } });
  assert.equal(afterDelete.body.transaction.operationalData, null); assert.ok(afterDelete.body.transaction.operationalDataDeletedAt);
  assert.equal(afterDelete.body.transaction.status, 'COMPLETED');
});

test('replay e conflito de idempotência são auditados sem duplicar receção', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'intake-replay@example.com'); const user = [...context.users.values()][0]; user.status = 'ACTIVE';
  const loggedIn = await login(context, user.email); const csrfToken = (await csrf(context, loggedIn.cookie)).body.csrfToken;
  const headers = { cookie: loggedIn.cookie, 'x-csrf-token': csrfToken, 'idempotency-key': 'same-key' }; const body = { reference: 'REPLAY-001', amount: 10, currency: 'MZN' };
  assert.equal((await request(context.baseUrl, '/api/transactions', { method: 'POST', headers, body: JSON.stringify(body) })).response.status, 201);
  assert.equal((await request(context.baseUrl, '/api/transactions', { method: 'POST', headers, body: JSON.stringify(body) })).response.status, 200);
  const conflict = await request(context.baseUrl, '/api/transactions', { method: 'POST', headers, body: JSON.stringify({ ...body, amount: 11 }) });
  assert.equal(conflict.response.status, 409);
  assert.equal(context.audits.filter((entry) => entry.action === 'TRANSACTION_RECEIVED').length, 1);
  assert.equal(context.audits.some((entry) => entry.action === 'TRANSACTION_IDEMPOTENCY_REPLAY'), true);
  assert.equal(context.audits.some((entry) => entry.action === 'TRANSACTION_IDEMPOTENCY_CONFLICT'), true);
  assert.doesNotMatch(JSON.stringify(context.audits), /REPLAY-001|same-key|11/);
});

test('receção rejeita chave, campos e metadata sensível sem persistir a operação', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'intake-invalid@example.com'); const user = [...context.users.values()][0]; user.status = 'ACTIVE';
  const loggedIn = await login(context, user.email); const csrfToken = (await csrf(context, loggedIn.cookie)).body.csrfToken;
  const headers = { cookie: loggedIn.cookie, 'x-csrf-token': csrfToken };
  const cases = [
    [{ reference: 'NO-KEY', amount: 10, currency: 'MZN' }, 400],
    [{ reference: '', amount: 10, currency: 'MZN', metadata: {} }, 400],
    [{ reference: 'BAD-AMOUNT', amount: 0, currency: 'MZN' }, 400],
    [{ reference: 'BAD-CURRENCY', amount: 10, currency: 'EURO' }, 400],
    [{ reference: 'BAD-FIELD', amount: 10, currency: 'MZN', password: 'secret' }, 400],
    [{ reference: 'BAD-METADATA', amount: 10, currency: 'MZN', metadata: { nested: { password: 'secret' } } }, 400]
  ];
  for (const [index, [body, status]] of cases.entries()) { const result = await request(context.baseUrl, '/api/transactions', { method: 'POST', headers: { ...headers, ...(index > 0 && body.reference ? { 'idempotency-key': body.reference } : {}) }, body: JSON.stringify(body) }); assert.equal(result.response.status, status); }
  assert.equal(context.transactions.length, 2);
  assert.equal(context.audits.some((entry) => entry.action === 'TRANSACTION_REJECTED'), true);
  assert.doesNotMatch(JSON.stringify(context.audits), /secret|password|BAD-METADATA/i);
});

test('frontend básico é servido com os fluxos pedidos', async (t) => {
  const context = await setup(); t.after(context.close);
  const response = await fetch(`${context.baseUrl}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /register-form/);
  assert.match(html, /login-form/);
  assert.match(html, /account-status/);
  assert.match(html, /dashboard-view/);
  assert.match(html, /history-filters/);
});

test('dashboards aplicam permissões e isolamento por âmbito', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Admin', 'admin-dashboard@example.com'); await register(context, 'Merchant One', 'dashboard-one@example.com'); await register(context, 'Merchant Two', 'dashboard-two@example.com');
  const [admin, one, two] = [...context.users.values()];
  admin.role = 'ADMIN'; admin.status = 'ACTIVE'; one.status = 'ACTIVE'; two.status = 'ACTIVE';
  context.transactions[0].merchant_id = one.id; context.transactions[0].created_at = '2026-12-01T10:00:00.000Z';
  context.transactions[0].amount = '10.00'; context.transactions[0].status = 'COMPLETED';
  context.transactions[1].merchant_id = two.id; context.transactions[1].created_at = '2026-12-02T10:00:00.000Z';
  const adminLogin = await login(context, admin.email);
  const merchantLogin = await login(context, one.email);
  const adminDashboard = await request(context.baseUrl, '/api/dashboard/admin', { headers: { cookie: adminLogin.cookie } });
  assert.equal(adminDashboard.response.status, 200);
  assert.equal(adminDashboard.body.scope, 'global');
  assert.equal(adminDashboard.body.summary.total, 2);
  const merchantDashboard = await request(context.baseUrl, '/api/dashboard/operations', { headers: { cookie: merchantLogin.cookie } });
  assert.equal(merchantDashboard.response.status, 200);
  assert.equal(merchantDashboard.body.summary.total, 1);
  assert.equal(merchantDashboard.body.summary.volume, 10);
  assert.equal((await request(context.baseUrl, '/api/dashboard/admin', { headers: { cookie: merchantLogin.cookie } })).response.status, 403);
});

test('histórico suporta pesquisa, filtros, paginação e detalhes sem dados temporários', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'Merchant One', 'history-one@example.com'); await register(context, 'Merchant Two', 'history-two@example.com');
  const [one, two] = [...context.users.values()]; one.status = 'ACTIVE'; two.status = 'ACTIVE';
  context.transactions[0].merchant_id = one.id; context.transactions[0].reference = 'VISIBLE-001'; context.transactions[0].created_at = '2026-12-01T10:00:00.000Z';
  context.transactions[1].merchant_id = two.id; context.transactions[1].reference = 'PRIVATE-002';
  const loggedIn = await login(context, one.email);
  const history = await request(context.baseUrl, '/api/transactions/history?q=VISIBLE&limit=1', { headers: { cookie: loggedIn.cookie } });
  assert.equal(history.response.status, 200);
  assert.equal(history.body.total, 1);
  assert.equal(history.body.transactions[0].reference, 'VISIBLE-001');
  assert.equal('metadata' in history.body.transactions[0], false);
  const details = await request(context.baseUrl, '/api/transactions/tx-1', { headers: { cookie: loggedIn.cookie } });
  assert.equal(details.response.status, 200);
  assert.equal(details.body.transaction.id, 'tx-1');
  assert.equal((await request(context.baseUrl, '/api/transactions/tx-2', { headers: { cookie: loggedIn.cookie } })).response.status, 404);
  assert.equal((await request(context.baseUrl, '/api/transactions/history?limit=0', { headers: { cookie: loggedIn.cookie } })).response.status, 400);
});
