const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const port = 46000 + Math.floor(Math.random() * 1000);
let redisProcess;
let temporaryDirectory;

function run(command, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, ...env } });
    child.once('error', reject); child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} terminou com código ${code || signal}`)));
  });
}
function waitForRedis() {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const check = () => {
      const probe = spawn('redis-cli', ['-h', '127.0.0.1', '-p', String(port), 'ping'], { stdio: 'ignore' });
      probe.once('exit', (code) => { if (code === 0) resolve(); else if (++attempts < 100) setTimeout(check, 20); else reject(new Error('Redis temporário não ficou disponível.')); });
      probe.once('error', reject);
    };
    check();
  });
}
async function stopRedis() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await run('redis-cli', ['-h', '127.0.0.1', '-p', String(port), 'shutdown', 'nosave']).catch(() => redisProcess?.kill('SIGTERM'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const probe = spawn('redis-cli', ['-h', '127.0.0.1', '-p', String(port), 'ping'], { stdio: 'ignore' });
    const alive = await new Promise((resolve) => { probe.once('exit', (code) => resolve(code === 0)); probe.once('error', () => resolve(false)); });
    if (!alive) break;
  }
  if (redisProcess && redisProcess.exitCode === null) await new Promise((resolve) => redisProcess.once('exit', resolve));
}

(async () => {
  try {
    temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'paynexa-redis-integration-'));
    redisProcess = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--dir', temporaryDirectory, '--appendonly', 'yes', '--appendfsync', 'always', '--save', ''], { stdio: 'inherit' });
    await waitForRedis();
    const pattern = process.env.REDIS_TEST_NAME_PATTERN ? ['--test-name-pattern', process.env.REDIS_TEST_NAME_PATTERN] : [];
    await run(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', ...pattern, 'backend/tests/redis-device-task-queue.integration.test.js'], { REDIS_INTEGRATION_URL: `redis://127.0.0.1:${port}`, REDIS_INTEGRATION_PORT: String(port), REDIS_INTEGRATION_DIR: temporaryDirectory });
  } finally {
    await stopRedis();
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
