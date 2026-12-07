const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

function repositories() {
  const users = new Map();
  const settings = new Map();
  let sequence = 1;
  return {
    users,
    settings,
    userRepository: {
      async create({ name, email, passwordHash }) { const user = { id: `user-${sequence++}`, name, email, password_hash: passwordHash, role: 'MERCHANT', status: 'PENDING', token_version: 0 }; users.set(user.id, user); settings.set(user.id, {}); return user; },
      async findByEmail(email) { return [...users.values()].find((user) => user.email === email) || null; },
      async findByIdForSession(id, version) { const user = users.get(id); return user && user.token_version === version ? user : null; },
      async incrementTokenVersion(id) { users.get(id).token_version += 1; },
      async getSettings(userId) { return settings.get(userId) || {}; },
      async updateEmolaNumber(userId, emolaNumber) { const value = { ...(settings.get(userId) || {}), emola_number: emolaNumber }; settings.set(userId, value); return value; },
      async clearEmolaNumber(userId) { const value = { ...(settings.get(userId) || {}) }; delete value.emola_number; settings.set(userId, value); return value; }
    },
    auditRepository: { async record() {} },
    transactionRepository: { async listForUser() { return []; }, async findForUser() { return null; } }
  };
}

async function setup() {
  const deps = repositories(); const server = createApp(deps).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { ...deps, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function request(context, path, options = {}) {
  const response = await fetch(`${context.baseUrl}${path}`, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  const text = response.status === 204 ? '' : await response.text();
  return { response, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function registerAndActivate(context, email) {
  await request(context, '/api/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Conta Teste', email, password: 'correct horse battery staple' }) });
  const user = [...context.users.values()].find((item) => item.email === email); user.status = 'ACTIVE';
  const login = await request(context, '/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password: 'correct horse battery staple' }) });
  const csrf = await request(context, '/api/auth/csrf', { headers: { cookie: login.cookie } });
  return { cookie: login.cookie, csrf: csrf.body.csrfToken, user };
}

test('conta consulta, cria e atualiza o próprio número e-Mola sem cruzar contas', async (t) => {
  const context = await setup(); t.after(context.close);
  const first = await registerAndActivate(context, 'first@example.com');
  const second = await registerAndActivate(context, 'second@example.com');
  const initial = await request(context, '/api/users/me/settings', { headers: { cookie: first.cookie } });
  assert.equal(initial.response.status, 200); assert.equal(initial.body.settings.emolaNumber, null);
  const created = await request(context, '/api/users/me/settings', { method: 'PATCH', headers: { cookie: first.cookie, 'x-csrf-token': first.csrf }, body: JSON.stringify({ emolaNumber: '861234567' }) });
  assert.equal(created.response.status, 200); assert.equal(created.body.settings.emolaNumber, '861234567');
  const updated = await request(context, '/api/users/me/settings', { method: 'PATCH', headers: { cookie: first.cookie, 'x-csrf-token': first.csrf }, body: JSON.stringify({ emolaNumber: '871234567' }) });
  assert.equal(updated.body.settings.emolaNumber, '871234567');
  const own = await request(context, '/api/users/me/settings', { headers: { cookie: first.cookie } });
  const other = await request(context, '/api/users/me/settings', { headers: { cookie: second.cookie } });
  assert.equal(own.body.settings.emolaNumber, '871234567'); assert.equal(other.body.settings.emolaNumber, null); assert.notEqual(first.user.id, second.user.id);
  assert.equal((await request(context, `/api/users/${second.user.id}/settings`, { headers: { cookie: first.cookie } })).response.status, 404);
});

test('e-Mola exige autenticação e CSRF para guardar', async (t) => {
  const context = await setup(); t.after(context.close);
  assert.equal((await request(context, '/api/users/me/settings')).response.status, 401);
  const account = await registerAndActivate(context, 'csrf@example.com');
  assert.equal((await request(context, '/api/users/me/settings', { method: 'PATCH', headers: { cookie: account.cookie }, body: JSON.stringify({ emolaNumber: '861234567' }) })).response.status, 403);
});

test('conta pode eliminar o próprio número e a API confirma configuração vazia', async (t) => {
  const context = await setup(); t.after(context.close);
  const account = await registerAndActivate(context, 'delete@example.com');
  await request(context, '/api/users/me/settings', { method: 'PATCH', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf }, body: JSON.stringify({ emolaNumber: '861234567' }) });
  const deleted = await request(context, '/api/users/me/settings', { method: 'DELETE', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf } });
  assert.equal(deleted.response.status, 200); assert.equal(deleted.body.settings.emolaNumber, null);
  assert.equal((await request(context, '/api/users/me/settings', { headers: { cookie: account.cookie } })).body.settings.emolaNumber, null);
});
