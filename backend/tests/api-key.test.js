const test = require('node:test');
const assert = require('node:assert/strict');
const { createApiKey, verifyApiKey, parseBearerToken } = require('../src/security/apiKey');
const { createApiKeyService } = require('../src/services/apiKeyService');
const { createApp } = require('../src/app');
const { encryptOperationalData } = require('../src/security/operationalDataCrypto');

process.env.OPERATIONS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

test('gera API key segura e permite verificar apenas o segredo original', () => {
  const generated = createApiKey();
  assert.match(generated.apiKey, /^pnx_live_[A-Za-z0-9_-]+$/);
  assert.ok(Buffer.isBuffer(generated.keyHash));
  assert.ok(Buffer.isBuffer(generated.keySalt));
  assert.notEqual(generated.keyHash.toString('hex'), generated.apiKey);
  assert.equal(verifyApiKey(generated.apiKey, generated.keyHash, generated.keySalt), true);
  assert.equal(verifyApiKey(`${generated.apiKey}x`, generated.keyHash, generated.keySalt), false);
});

test('extrai Bearer estrito sem aceitar formatos alternativos', () => {
  assert.equal(parseBearerToken('Bearer pnx_live_secret'), 'pnx_live_secret');
  assert.equal(parseBearerToken('bearer pnx_live_secret'), 'pnx_live_secret');
  assert.equal(parseBearerToken('Basic pnx_live_secret'), null);
  assert.equal(parseBearerToken('Bearer'), null);
  assert.equal(parseBearerToken(undefined), null);
});

test('serviço gera, consulta e revoga uma credencial sem devolver hash', async () => {
  let current = null;
  const userRepository = {
    async getApiKeyStatus() { return current; },
    async createApiKey(values) { current = { id: 'key-1', key_prefix: values.keyPrefix, status: 'ACTIVE', created_at: '2026-12-07T00:00:00.000Z', revoked_at: null }; return current; },
    async revokeApiKey() { current = { ...current, status: 'REVOKED', revoked_at: '2026-12-07T01:00:00.000Z' }; return current; }
  };
  const service = createApiKeyService({ userRepository });
  const created = await service.generate({ id: 'user-1', status: 'ACTIVE' });
  assert.match(created.apiKey, /^pnx_live_/);
  assert.equal('keyHash' in created, false);
  assert.equal((await service.status('user-1')).configured, true);
  assert.equal((await service.revoke({ id: 'user-1', status: 'ACTIVE' })).revoked, true);
  assert.equal((await service.status('user-1')).status, 'REVOKED');
});

function integrationRepositories() {
  const users = new Map(); const keys = new Map(); const transactions = []; let sequence = 1;
  const userRepository = {
    users,
    async create({ name, email, passwordHash }) { const user = { id: `user-${sequence++}`, name, email, password_hash: passwordHash, role: 'MERCHANT', status: 'PENDING', token_version: 0 }; users.set(user.id, user); return user; },
    async findByEmail(email) { return [...users.values()].find((user) => user.email === email) || null; },
    async findByIdForSession(id, version) { const user = users.get(id); return user && user.token_version === version ? user : null; },
    async incrementTokenVersion(id) { users.get(id).token_version += 1; },
    async getApiKeyStatus(userId) { return keys.get(userId) || null; },
    async createApiKey(values) { const record = { id: `key-${keys.size + 1}`, user_id: values.userId, key_prefix: values.keyPrefix, key_salt: values.keySalt, key_hash: values.keyHash, status: 'ACTIVE', created_at: new Date().toISOString(), revoked_at: null }; keys.set(values.userId, record); return record; },
    async findActiveApiKeyByPrefix(prefix) { return [...keys.values()].filter((key) => key.status === 'ACTIVE' && key.key_prefix === prefix).map((key) => ({ ...key, name: users.get(key.user_id).name, email: users.get(key.user_id).email, role: users.get(key.user_id).role, user_status: users.get(key.user_id).status })); },
    async revokeApiKey(userId) { const key = keys.get(userId); if (!key || key.status !== 'ACTIVE') return null; key.status = 'REVOKED'; key.revoked_at = new Date().toISOString(); return key; }
  };
  return {
    users,
    transactions,
    userRepository,
    auditRepository: { async record() {} },
    historyRepository: { async recordEvent() {}, async listForOperation() { return []; }, async listAttempts() { return []; } },
    transactionRepository: {
      async findByIdempotencyKey(userId, idempotencyKey) { return transactions.find((item) => item.merchant_id === userId && item.idempotency_key === idempotencyKey) || null; },
      async create({ merchantId, idempotencyKey, operationalData, operationalDataFingerprint }) { const item = { id: `tx-${transactions.length + 1}`, merchant_id: merchantId, idempotency_key: idempotencyKey, status: 'PENDING', operational_data_encrypted: encryptOperationalData(operationalData), operational_data_fingerprint: operationalDataFingerprint }; transactions.push(item); return item; },
      async findForUser() { return null; }
    }
  };
}

async function integrationSetup(options = {}) {
  const dependencies = { ...integrationRepositories(), apiRateLimitOptions: options.apiRateLimitOptions };
  const server = createApp(dependencies).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { ...dependencies, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function http(context, path, options = {}) {
  const response = await fetch(`${context.baseUrl}${path}`, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  return { response, body, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function activeSession(context, email) {
  await http(context, '/api/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Conta API', email, password: 'correct horse battery staple' }) });
  const user = [...context.users.values()].find((item) => item.email === email); user.status = 'ACTIVE';
  const login = await http(context, '/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password: 'correct horse battery staple' }) });
  const csrf = await http(context, '/api/auth/csrf', { headers: { cookie: login.cookie } });
  return { user, cookie: login.cookie, csrf: csrf.body.csrfToken };
}

test('API key autentica operações sem sessão, aplica idempotência e revogação', async (t) => {
  const context = await integrationSetup(); t.after(context.close);
  const account = await activeSession(context, 'api@example.com');
  const other = await activeSession(context, 'other-api@example.com');
  const pendingRegistration = await http(context, '/api/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Pendente', email: 'pending-api@example.com', password: 'correct horse battery staple' }) });
  const pendingUser = [...context.users.values()].find((item) => item.email === 'pending-api@example.com');
  const pendingLogin = await http(context, '/api/auth/login', { method: 'POST', body: JSON.stringify({ email: pendingUser.email, password: 'correct horse battery staple' }) });
  const pendingCsrf = await http(context, '/api/auth/csrf', { headers: { cookie: pendingLogin.cookie } });
  assert.equal(pendingRegistration.response.status, 201);
  assert.equal((await http(context, '/api/users/me/api-key', { method: 'POST', headers: { cookie: pendingLogin.cookie, 'x-csrf-token': pendingCsrf.body.csrfToken } })).response.status, 403);
  const createdKey = await http(context, '/api/users/me/api-key', { method: 'POST', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf } });
  assert.equal(createdKey.response.status, 201); assert.match(createdKey.body.apiKey.apiKey, /^pnx_live_/);
  const status = await http(context, '/api/users/me/api-key', { headers: { cookie: account.cookie } });
  assert.equal(status.body.apiKey.configured, true); assert.equal('apiKey' in status.body.apiKey, false); assert.equal(JSON.stringify(status.body).includes(createdKey.body.apiKey.apiKey), false);
  const body = { N: '012345678', S: '000001', O1: '123456', O2: '654321' };
  const headers = { authorization: `Bearer ${createdKey.body.apiKey.apiKey}`, 'idempotency-key': 'external-1' };
  const created = await http(context, '/api/transactions', { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(created.response.status, 201); assert.equal('operationalData' in created.body.transaction, false);
  assert.equal((await http(context, '/api/transactions', { method: 'POST', headers: { authorization: 'Bearer pnx_live_invalid', 'idempotency-key': 'invalid-1' }, body: JSON.stringify(body) })).response.status, 401);
  assert.equal(context.transactions[0].merchant_id, account.user.id); assert.notEqual(context.transactions[0].merchant_id, other.user.id);
  assert.equal((await http(context, '/api/transactions', { method: 'POST', headers, body: JSON.stringify(body) })).response.status, 200);
  assert.equal((await http(context, '/api/transactions', { method: 'POST', headers, body: JSON.stringify({ ...body, O2: '000002' }) })).response.status, 409);
  assert.equal((await http(context, '/api/transactions', { method: 'POST', headers: { ...headers, 'idempotency-key': 'external-2' }, body: JSON.stringify({ ...body, merchant_id: 'other-account' }) })).response.status, 400);
  assert.equal((await http(context, '/api/users/me/api-key', { method: 'DELETE', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf } })).response.status, 200);
  assert.equal((await http(context, '/api/transactions', { method: 'POST', headers: { authorization: `Bearer ${createdKey.body.apiKey.apiKey}`, 'idempotency-key': 'external-3' }, body: JSON.stringify(body) })).response.status, 401);
  const replacement = await http(context, '/api/users/me/api-key', { method: 'POST', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf } });
  assert.equal(replacement.response.status, 201); assert.notEqual(replacement.body.apiKey.apiKey, createdKey.body.apiKey.apiKey);
});

test('API key bloqueia conta suspensa e aplica rate limit por chave/IP', async (t) => {
  const context = await integrationSetup({ apiRateLimitOptions: { max: 1, windowMs: 60_000 } }); t.after(context.close);
  const account = await activeSession(context, 'limited@example.com');
  const key = await http(context, '/api/users/me/api-key', { method: 'POST', headers: { cookie: account.cookie, 'x-csrf-token': account.csrf } });
  const headers = { authorization: `Bearer ${key.body.apiKey.apiKey}`, 'idempotency-key': 'limit-1' };
  const body = JSON.stringify({ N: '012345678', S: '000001', O1: '123456', O2: '654321' });
  assert.equal((await http(context, '/api/transactions', { method: 'POST', headers, body })).response.status, 201);
  assert.equal((await http(context, '/api/transactions', { method: 'POST', headers: { ...headers, 'idempotency-key': 'limit-2' }, body })).response.status, 429);
  account.user.status = 'SUSPENDED';
  const invalidated = await http(context, '/api/transactions', { method: 'POST', headers: { authorization: headers.authorization, 'idempotency-key': 'limit-3' }, body });
  assert.equal(invalidated.response.status, 403);
});
