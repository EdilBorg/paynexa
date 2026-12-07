const STAGE_STATES = Object.freeze({
  WAITING_STAGE_1: 'WAITING_STAGE_1',
  WAITING_STAGE_2: 'WAITING_STAGE_2',
  WAITING_STAGE_3: 'WAITING_STAGE_3',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED'
});

const TRANSITIONS = Object.freeze({
  WAITING_STAGE_1: new Set(['WAITING_STAGE_2', 'FAILED']),
  WAITING_STAGE_2: new Set(['WAITING_STAGE_3', 'FAILED']),
  WAITING_STAGE_3: new Set(['COMPLETED', 'FAILED']),
  COMPLETED: new Set(),
  FAILED: new Set()
});

const STAGE_FIELDS = Object.freeze({ STAGE_1: ['N', 'S'], STAGE_2: ['O1'], STAGE_3: ['O2'] });
const MAX_OPERATIONAL_VALUE_LENGTH = 500;

function operationError(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }

function validateStagePayload(stage, body = {}) {
  const fields = STAGE_FIELDS[stage];
  if (!fields) throw operationError('Etapa de operação inválida.');
  const keys = Object.keys(body);
  if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) throw operationError(`Payload da ${stage} não permitido. Esperado: ${fields.join(', ')}.`);
  for (const field of fields) {
    if (typeof body[field] !== 'string' || body[field].length < 1 || body[field].length > MAX_OPERATIONAL_VALUE_LENGTH) {
      throw operationError(`${field} deve conter entre 1 e ${MAX_OPERATIONAL_VALUE_LENGTH} caracteres.`);
    }
  }
  return Object.fromEntries(fields.map((field) => [field, body[field]]));
}

function assertStageTransition(from, to) {
  if (!TRANSITIONS[from]?.has(to)) throw operationError(`Transição de estado ${from} para ${to} não permitida.`);
}

module.exports = { STAGE_STATES, STAGE_FIELDS, MAX_OPERATIONAL_VALUE_LENGTH, validateStagePayload, assertStageTransition, operationError };
