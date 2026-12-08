const test = require('node:test');
const assert = require('node:assert/strict');
const { createInMemoryDeviceTaskQueue } = require('../src/services/inMemoryDeviceTaskQueue');
const { createDeviceTaskService } = require('../src/services/deviceTaskService');
const { createApp } = require('../src/app');

function taskInput(overrides = {}) {
  return {
    ownerId: 'owner-1', deviceId: 'device-1', operationId: 'operation-1', taskType: 'CHECK_OPERATION_STATUS',
    instruction: { command: 'check-status', reference: 'SYNTHETIC-001' }, maxAttempts: 2, ...overrides
  };
}

test('adapter em memória faz claim concorrente e associa a tarefa ao dispositivo', async () => {
  const queue = createInMemoryDeviceTaskQueue({ leaseMs: 1000 });
  await queue.enqueue(taskInput()); await queue.enqueue(taskInput({ operationId: 'operation-2' }));
  const [first, second] = await Promise.all([queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }), queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' })]);
  assert.notEqual(first.taskId, second.taskId);
  assert.equal(first.ownerId, 'owner-1'); assert.equal(second.deviceId, 'device-1');
  assert.equal(await queue.claimNext({ ownerId: 'owner-2', deviceId: 'device-1' }), null);
});

test('lease expirado permite novo claim e o lease antigo não pode concluir a tarefa', async () => {
  let now = 1000;
  const queue = createInMemoryDeviceTaskQueue({ clock: () => now, leaseMs: 10, retryDelayMs: 5 });
  await queue.enqueue(taskInput());
  const claimed = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }); now = 1016;
  const reclaimed = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' });
  assert.notEqual(claimed.leaseId, reclaimed.leaseId);
  await assert.rejects(() => queue.complete({ ...claimed, result: { status: 'COMPLETED' } }), /lease|sessão|claim/i);
});

test('confirmação repetida é idempotente e retries transitórios são limitados', async () => {
  let now = 1000;
  const queue = createInMemoryDeviceTaskQueue({ clock: () => now, retryDelayMs: 10, leaseMs: 100, maxAttempts: 2 });
  await queue.enqueue(taskInput({ maxAttempts: 2 }));
  const claimed = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' });
  const received = await queue.receive({ ...claimed }); const repeated = await queue.receive({ ...claimed });
  assert.deepEqual(repeated, received);
  await assert.rejects(() => queue.complete({ ...claimed, result: { password: 'secret' } }), /sensíveis|permitido/i);
  const retry = await queue.fail({ ...claimed, failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' });
  assert.equal(retry.retryScheduled, true); now = 1011;
  const second = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' });
  await queue.receive({ ...second });
  const definitive = await queue.fail({ ...second, failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' });
  assert.equal(definitive.retryScheduled, false); assert.equal(definitive.task.status, 'FAILED'); assert.equal(definitive.task.result.failureClass, 'DEFINITIVE');
});

test('falha definitiva não reabre a tarefa', async () => {
  const queue = createInMemoryDeviceTaskQueue(); await queue.enqueue(taskInput());
  const claimed = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }); await queue.receive({ ...claimed });
  const failed = await queue.fail({ ...claimed, failureClass: 'DEFINITIVE', reasonCode: 'REJECTED' });
  assert.equal(failed.task.status, 'FAILED');
  await assert.rejects(() => queue.receive({ ...claimed }), /lease|terminal|estado|disponível|concluir/i);
});

test('enqueue determinístico recupera a mesma tarefa sem duplicar após replay', async () => {
  const queue = createInMemoryDeviceTaskQueue();
  const input = { ...taskInput(), taskId: 'operation-1:OPERATION_STAGE_N_S' };
  const first = await queue.enqueue(input); const replay = await queue.enqueue(input);
  assert.equal(replay.taskId, first.taskId);
  assert.equal([...queue._tasks.values()].length, 1);
});

function makeRepositories() {
  const users = new Map(); const devices = new Map(); const audits = []; const transactions = [{ id: 'operation-1', merchant_id: 'user-1', reference: 'SYNTHETIC-001', amount: 1, currency: 'MZN', status: 'PENDING' }];
  let sequence = 1;
  return {
    users, devices, audits, transactions,
    userRepository: {
      async create(values) { const user = { id: `user-${sequence++}`, name: values.name, email: values.email, password_hash: values.passwordHash, role: 'MERCHANT', status: 'PENDING', token_version: 0 }; users.set(user.id, user); return user; },
      async findByEmail(email) { return [...users.values()].find((user) => user.email === email) || null; },
      async findByIdForSession(id, version) { const user = users.get(id); return user && user.token_version === version ? user : null; },
      async incrementTokenVersion(id) { users.get(id).token_version += 1; }
    },
    transactionRepository: {
      async findForUser(id, user) { return transactions.find((item) => item.id === id && item.merchant_id === user.id) || null; }
    },
    deviceRepository: {
      async create(values) { const device = { id: `device-${devices.size + 1}`, owner_id: values.ownerId, external_reference: values.externalReference, display_name: values.displayName, credential_hash: values.credentialHash, status: 'ACTIVE', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }; devices.set(device.id, device); return device; },
      async listForUser(user) { return [...devices.values()].filter((device) => user.role === 'ADMIN' || device.owner_id === user.id); },
      async findForUser(id, user) { return [...devices.values()].find((device) => device.id === id && (user.role === 'ADMIN' || device.owner_id === user.id)) || null; },
      async findByCredentialHash(hash) { return [...devices.values()].find((device) => device.credential_hash === hash) || null; },
      async updateForUser(id, user, changes) { const device = await this.findForUser(id, user); if (!device) return null; Object.assign(device, changes); return device; },
      async revokeForUser(id, user) { return this.updateForUser(id, user, { status: 'REVOKED' }); }
    },
    auditRepository: { async record(entry) { audits.push(entry); } }
  };
}

async function setup() {
  const repositories = makeRepositories();
  const queue = createInMemoryDeviceTaskQueue();
  const taskService = createDeviceTaskService({ queue, ...repositories });
  const app = createApp({ ...repositories, deviceTaskQueue: queue, deviceTaskService: taskService });
  const server = app.listen(0); await new Promise((resolve) => server.once('listening', resolve));
  return { ...repositories, queue, taskService, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function request(context, path, options = {}) {
  const response = await fetch(`${context.baseUrl}${path}`, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  const body = response.status === 204 ? null : await response.json(); return { response, body, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
async function register(context, email) { return request(context, '/api/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Device Owner', email, password: 'correct horse battery staple' }) }); }
async function login(context, email) { return request(context, '/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password: 'correct horse battery staple' }) }); }
async function csrf(context, cookie) { return request(context, '/api/auth/csrf', { headers: { cookie } }); }

test('provisionamento, isolamento, polling, confirmação e revogação funcionam por dispositivo', async (t) => {
  const context = await setup(); t.after(context.close);
  await register(context, 'owner-one@example.com'); await register(context, 'owner-two@example.com');
  const [ownerOne, ownerTwo] = [...context.users.values()]; ownerOne.status = 'ACTIVE'; ownerTwo.status = 'ACTIVE';
  const loginOne = await login(context, ownerOne.email); const loginTwo = await login(context, ownerTwo.email); const csrfToken = (await csrf(context, loginOne.cookie)).body.csrfToken;
  const provisioned = await request(context, '/api/devices', { method: 'POST', headers: { cookie: loginOne.cookie, 'x-csrf-token': csrfToken }, body: JSON.stringify({ externalReference: 'phone-1', displayName: 'Synthetic Android' }) });
  assert.equal(provisioned.response.status, 201); assert.equal(typeof provisioned.body.provisioningSecret, 'string'); assert.equal('credential_hash' in provisioned.body.device, false);
  const deviceId = provisioned.body.device.id; const secret = provisioned.body.provisioningSecret;
  assert.equal((await request(context, '/api/devices', { headers: { cookie: loginTwo.cookie } })).body.devices.length, 0);
  assert.equal((await request(context, `/api/devices/${deviceId}`, { headers: { cookie: loginTwo.cookie } })).response.status, 404);
  await context.taskService.enqueue(taskInput({ ownerId: ownerOne.id, deviceId, operationId: 'operation-1' }));
  const authHeaders = { authorization: `Device ${secret}` };
  const polled = await request(context, '/api/device/tasks/next', { headers: authHeaders }); assert.equal(polled.response.status, 200); assert.equal(polled.body.task.deviceId, deviceId);
  const received = await request(context, `/api/device/tasks/${polled.body.task.taskId}/received`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ leaseId: polled.body.task.leaseId }) }); assert.equal(received.response.status, 200);
  const repeated = await request(context, `/api/device/tasks/${polled.body.task.taskId}/received`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ leaseId: polled.body.task.leaseId }) }); assert.equal(repeated.response.status, 200);
  const completed = await request(context, `/api/device/tasks/${polled.body.task.taskId}/completed`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ leaseId: polled.body.task.leaseId, result: { status: 'COMPLETED' } }) }); assert.equal(completed.response.status, 200);
  assert.equal((await request(context, `/api/device/tasks/${polled.body.task.taskId}/completed`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ leaseId: polled.body.task.leaseId, result: { status: 'COMPLETED' } }) })).response.status, 200);
  const revoke = await request(context, `/api/devices/${deviceId}/revoke`, { method: 'POST', headers: { cookie: loginOne.cookie, 'x-csrf-token': csrfToken } }); assert.equal(revoke.response.status, 200);
  assert.equal((await request(context, '/api/device/tasks/next', { headers: authHeaders })).response.status, 401);
  assert.equal((await request(context, '/api/device/tasks/next', { headers: { authorization: 'Device invalid-credential' } })).response.status, 401);
  assert.doesNotMatch(JSON.stringify(context.audits), /correct horse|Device |SYNTHETIC|secret|credential_hash/i);
});
