const SENSITIVE_KEYS = new Set(['password', 'passcode', 'secret', 'token', 'access_token', 'api_key', 'client_secret', 'credential', 'credentials', 'pin', 'otp', 'cvv', 'cvc', 'approval_code', 'authorization_code', 'private_key']);
const TASK_TYPE = /^[A-Z][A-Z0-9_.-]{0,63}$/;
const TASK_STATES = Object.freeze({ AVAILABLE: 'AVAILABLE', CLAIMED: 'CLAIMED', RECEIVED: 'RECEIVED', COMPLETED: 'COMPLETED', FAILED: 'FAILED' });
const FAILURE_CLASSES = Object.freeze({ TRANSIENT: 'TRANSIENT', DEFINITIVE: 'DEFINITIVE' });

function taskError(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }

function validateSafeObject(value, depth = 0, keys = { count: 0 }) {
  if (depth > 5) throw taskError('A instrução excede a profundidade máxima.');
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (Array.isArray(value)) { if (value.length > 50) throw taskError('A instrução excede o limite de itens.'); return value.map((item) => validateSafeObject(item, depth + 1, keys)); }
  if (typeof value !== 'object') throw taskError('Instrução inválida.');
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) throw taskError('A tarefa contém dados sensíveis não permitidos.');
    if (key.length > 80 || ++keys.count > 50) throw taskError('A instrução excede o limite de estrutura.');
    output[key] = validateSafeObject(child, depth + 1, keys);
  }
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') > 8 * 1024) throw taskError('A instrução excede o tamanho máximo.');
  return output;
}

function validateTaskInput(input = {}) {
  if (!input.ownerId || !input.deviceId || !input.operationId) throw taskError('Associação da tarefa incompleta.');
  if (typeof input.taskType !== 'string' || !TASK_TYPE.test(input.taskType)) throw taskError('Tipo de tarefa inválido.');
  if (!input.instruction || typeof input.instruction !== 'object' || Array.isArray(input.instruction)) throw taskError('Instrução inválida.');
  const maxAttempts = input.maxAttempts === undefined ? 3 : Number(input.maxAttempts);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw taskError('Limite de tentativas inválido.');
  return { taskId: input.taskId || null, ownerId: input.ownerId, deviceId: input.deviceId, operationId: input.operationId, taskType: input.taskType, instruction: validateSafeObject(input.instruction), maxAttempts };
}

function validateTaskResult(result = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw taskError('Resultado de tarefa inválido.');
  const allowed = new Set(['status', 'reasonCode', 'code']);
  if (Object.keys(result).some((key) => !allowed.has(key))) throw taskError('Resultado de tarefa não permitido.');
  return validateSafeObject(result);
}
function assertFailureClass(value) { if (![FAILURE_CLASSES.TRANSIENT, FAILURE_CLASSES.DEFINITIVE].includes(value)) throw taskError('Classe de falha inválida.'); return value; }

function toTaskResponse(task) {
  return { taskId: task.id, ownerId: task.ownerId, deviceId: task.deviceId, operationId: task.operationId, taskType: task.taskType, instruction: task.instruction, status: task.status, attemptNumber: task.attemptNumber, leaseId: task.leaseId ?? null, leaseExpiresAt: task.leaseExpiresAt ? new Date(task.leaseExpiresAt).toISOString() : null, availableAt: new Date(task.availableAt).toISOString(), result: task.result ?? null };
}

module.exports = { TASK_STATES, FAILURE_CLASSES, validateTaskInput, validateTaskResult, assertFailureClass, toTaskResponse, taskError };
