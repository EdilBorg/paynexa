const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

function makeRepositories() {
  const users = new Map();
  const audits = [];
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
      async create({ merchantId, ...values }) {
        const transaction = { id: `tx-${transactions.length + 1}`, merchant_id: merchantId, status: 'PENDING', idempotency_key: values.idempotencyKey, ...values };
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
      }
    },
    auditRepository: { async record(entry) { audits.push(entry); } },
    historyRepository: { async recordEvent() {} },
    audits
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
  const forbiddenOperationalData = await request(context.baseUrl, '/api/transactions', {
    method: 'POST', headers: { cookie: loginOne.cookie, 'x-csrf-token': csrfToken, 'idempotency-key': 'temporary-1' },
    body: JSON.stringify({ reference: 'N-1', amount: 10, currency: 'MZN', metadata: { N: 'temporary' } })
  });
  assert.equal(forbiddenOperationalData.response.status, 400);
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

test('frontend básico é servido com os fluxos pedidos', async (t) => {
  const context = await setup(); t.after(context.close);
  const response = await fetch(`${context.baseUrl}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /register-form/);
  assert.match(html, /login-form/);
  assert.match(html, /account-status/);
});
