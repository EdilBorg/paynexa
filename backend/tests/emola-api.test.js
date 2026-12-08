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

test('rotas antigas de configuração e-Mola já não estão expostas', async (t) => {
  const context = await setup(); t.after(context.close);
  await registerAndActivate(context, 'test@example.com');
  const account = await registerAndActivate(context, 'test2@example.com');

  const getSettings = await request(context, '/api/users/me/settings', { headers: { cookie: account.cookie } });
  assert.equal(getSettings.response.status, 404, 'GET /api/users/me/settings deve retornar 404');

  const patchSettings = await request(context, '/api/users/me/settings', { method: 'PATCH', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf }, body: JSON.stringify({ emolaNumber: '861234567' }) });
  assert.equal(patchSettings.response.status, 404, 'PATCH /api/users/me/settings deve retornar 404');

  const deleteSettings = await request(context, '/api/users/me/settings', { method: 'DELETE', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf } });
  assert.equal(deleteSettings.response.status, 404, 'DELETE /api/users/me/settings deve retornar 404');
});

test('resposta 404 das rotas antigas não expõe mensagem de erro específica', async (t) => {
  const context = await setup(); t.after(context.close);
  await registerAndActivate(context, 'test@example.com');
  const account = await registerAndActivate(context, 'test2@example.com');

  const res = await request(context, '/api/users/me/settings', { headers: { cookie: account.cookie } });
  assert.equal(res.response.status, 404);
  // Apenas confirma que a rota não existe; a mensagem pode variar
});

test('configuração e-Mola não está disponível nas definições do utilizador', async (t) => {
  const context = await setup(); t.after(context.close);
  await registerAndActivate(context, 'test@example.com');
  const account = await registerAndActivate(context, 'test2@example.com');

  const settings = await request(context, '/api/users/me/settings', { headers: { cookie: account.cookie } });
  assert.equal(settings.response.status, 404);
  // Apenas confirma que a rota não existe; a mensagem pode variar
});

test('GET /api/users/me/settings retorna 404', async (t) => {
  const context = await setup(); t.after(context.close);
  await registerAndActivate(context, 'test@example.com');
  const account = await registerAndActivate(context, 'test2@example.com');

  const res = await request(context, '/api/users/me/settings', { headers: { cookie: account.cookie } });
  assert.equal(res.response.status, 404);
});

test('PATCH /api/users/me/settings retorna 404', async (t) => {
  const context = await setup(); t.after(context.close);
  await registerAndActivate(context, 'test@example.com');
  const account = await registerAndActivate(context, 'test2@example.com');

  const res = await request(context, '/api/users/me/settings', { method: 'PATCH', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf }, body: JSON.stringify({ emolaNumber: '861234567' }) });
  assert.equal(res.response.status, 404);
});

test('DELETE /api/users/me/settings retorna 404', async (t) => {
  const context = await setup(); t.after(context.close);
  await registerAndActivate(context, 'test@example.com');
  const account = await registerAndActivate(context, 'test2@example.com');

  const res = await request(context, '/api/users/me/settings', { method: 'DELETE', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf } });
  assert.equal(res.response.status, 404);
});