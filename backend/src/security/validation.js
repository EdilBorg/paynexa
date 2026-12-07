const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FORBIDDEN_OPERATION_KEYS = new Set(['n', 's', 'o1', 'o2']);
const FORBIDDEN_SENSITIVE_KEYS = new Set(['password', 'passcode', 'secret', 'token', 'access_token', 'api_key', 'client_secret', 'credential', 'credentials', 'pin', 'otp', 'cvv', 'cvc', 'approval_code', 'authorization_code', 'private_key']);
const MAX_METADATA_DEPTH = 5;
const MAX_METADATA_KEYS = 50;
const MAX_METADATA_BYTES = 8 * 1024;
const EMOLA_NUMBER = /^(86|87)\d{7}$/;

function validateEmolaNumber(value) {
  const number = typeof value === 'string' ? value : '';
  if (!EMOLA_NUMBER.test(number)) throw Object.assign(new Error('Número e-Mola inválido. Introduza 9 dígitos começando por 86 ou 87.'), { statusCode: 400 });
  return number;
}

function validateMetadata(metadata) {
  let keyCount = 0;
  function visit(value, depth) {
    if (depth > MAX_METADATA_DEPTH) throw new Error('A metadata excede a profundidade máxima.');
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_OPERATION_KEYS.has(key.toLowerCase())) {
        throw new Error('Dados operacionais temporários não podem ser persistidos.');
      }
      if (FORBIDDEN_SENSITIVE_KEYS.has(key.toLowerCase())) {
        throw new Error('Credenciais e dados sensíveis não podem ser enviados na operação.');
      }
      keyCount += 1;
      if (keyCount > MAX_METADATA_KEYS) throw new Error('A metadata excede o limite de chaves.');
      if (key.length > 80) throw new Error('A metadata contém uma chave demasiado longa.');
      visit(child, depth + 1);
    }
  }
  visit(metadata, 0);
  let serialized;
  try {
    serialized = JSON.stringify(metadata);
  } catch {
    throw new Error('Metadata inválida.');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_METADATA_BYTES) throw new Error('A metadata excede o tamanho máximo.');
  return metadata;
}

function validateRegistration(body = {}) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (name.length < 2 || name.length > 120) throw new Error('Nome inválido.');
  if (!EMAIL.test(email) || email.length > 254) throw new Error('Email inválido.');
  if (password.length < 10 || password.length > 128) throw new Error('A palavra-passe deve ter entre 10 e 128 caracteres.');
  return { name, email, password };
}

function validateTransaction(body = {}) {
  const forbiddenTopLevel = Object.keys(body).find((key) => FORBIDDEN_OPERATION_KEYS.has(key.toLowerCase()));
  if (forbiddenTopLevel) throw new Error('Dados operacionais temporários não podem ser persistidos.');
  const allowedKeys = new Set(['reference', 'amount', 'currency', 'metadata']);
  if (Object.keys(body).some((key) => !allowedKeys.has(key))) throw new Error('Campo de operação não permitido.');
  const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
  const amount = Number(body.amount);
  const currency = typeof body.currency === 'string' ? body.currency.trim().toUpperCase() : '';
  if (body.metadata !== undefined && (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata))) {
    throw new Error('Metadata inválida.');
  }
  const metadata = body.metadata === undefined ? {} : body.metadata;
  validateMetadata(metadata);
  if (!reference || reference.length > 120) throw new Error('Referência inválida.');
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Valor inválido.');
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Moeda inválida.');
  return { reference, amount, currency, metadata };
}

module.exports = { validateRegistration, validateTransaction, validateMetadata, validateEmolaNumber };
