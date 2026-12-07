const test = require('node:test');
const assert = require('node:assert/strict');
const { validateEmolaNumber } = require('../src/security/validation');

test('valida números e-Mola nacionais de 86 e 87', () => {
  assert.equal(validateEmolaNumber('861234567'), '861234567');
  assert.equal(validateEmolaNumber('871234567'), '871234567');
});

test('rejeita comprimento, prefixo e caracteres inválidos no e-Mola', () => {
  for (const value of ['86123456', '8612345678', '851234567', '881234567', '87A234567', '87 1234567', '87-1234567', '', null]) {
    assert.throws(() => validateEmolaNumber(value), /número e-Mola inválido/i);
  }
});
