const test = require('node:test');
const assert = require('node:assert/strict');
const { validateStagePayload, STAGE_STATES, assertStageTransition } = require('../src/domain/integrationOperationContracts');

test('valida N, S, O1, O2 e PHONE como strings de 1 a 500 caracteres preservando zeros', () => {
  assert.deepEqual(validateStagePayload('STAGE_1', { N: '0000000001', S: '01' }), { N: '0000000001', S: '01' });
  assert.deepEqual(validateStagePayload('STAGE_2', { O1: '0000000010' }), { O1: '0000000010' });
  assert.deepEqual(validateStagePayload('STAGE_3', { O2: '0000000011', PHONE: '86999999999' }), { O2: '0000000011', PHONE: '86999999999' });
});

test('rejeita campos adicionais e valores fora do contrato', () => {
  for (const payload of [{ N: '' }, { N: 'x'.repeat(501), S: '1' }, { N: '1', S: '' }, { N: '1', S: '1', reference: 'x' }]) {
    assert.throws(() => validateStagePayload('STAGE_1', payload), /inválid|permitido|dígitos|caracteres/i);
  }
  assert.throws(() => validateStagePayload('STAGE_2', { N: '1' }), /O1/i);
});

test('máquina de estados aceita apenas a sequência definida', () => {
  assert.deepEqual(STAGE_STATES, {
    WAITING_STAGE_1: 'WAITING_STAGE_1',
    WAITING_STAGE_2: 'WAITING_STAGE_2',
    WAITING_STAGE_3: 'WAITING_STAGE_3',
    WAITING_DELIVERY: 'WAITING_DELIVERY',
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED'
  });
  assert.doesNotThrow(() => assertStageTransition('WAITING_STAGE_1', 'WAITING_STAGE_2'));
  assert.doesNotThrow(() => assertStageTransition('WAITING_STAGE_2', 'WAITING_STAGE_3'));
  assert.doesNotThrow(() => assertStageTransition('WAITING_STAGE_3', 'WAITING_DELIVERY'));
  assert.doesNotThrow(() => assertStageTransition('WAITING_DELIVERY', 'COMPLETED'));
  assert.throws(() => assertStageTransition('WAITING_STAGE_1', 'COMPLETED'), /não permitida/i);
  assert.throws(() => assertStageTransition('WAITING_STAGE_3', 'COMPLETED'), /não permitida/i);
  assert.throws(() => assertStageTransition('COMPLETED', 'WAITING_STAGE_2'), /não permitida/i);
});
