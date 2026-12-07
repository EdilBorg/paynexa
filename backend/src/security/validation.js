const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
  const amount = Number(body.amount);
  const currency = typeof body.currency === 'string' ? body.currency.trim().toUpperCase() : '';
  const metadata = body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : {};
  const forbiddenKeys = new Set(['n', 's', 'o1', 'o2']);
  if (Object.keys(metadata).some((key) => forbiddenKeys.has(key.toLowerCase()))) {
    throw new Error('Dados operacionais temporários não podem ser persistidos.');
  }
  if (!reference || reference.length > 120) throw new Error('Referência inválida.');
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Valor inválido.');
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Moeda inválida.');
  return { reference, amount, currency, metadata };
}

module.exports = { validateRegistration, validateTransaction };
