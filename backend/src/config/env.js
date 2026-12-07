const dotenv = require('dotenv');

dotenv.config();

const port = Number.parseInt(process.env.PORT || '3000', 10);
const nodeEnv = process.env.NODE_ENV || 'development';

if (Number.isNaN(port) || port < 1 || port > 65535) {
  throw new Error('PORT deve ser um número entre 1 e 65535.');
}

module.exports = {
  nodeEnv,
  port,
  databaseUrl: process.env.DATABASE_URL || '',
  authSecret: process.env.AUTH_SECRET || 'development-only-change-me',
  sessionTtlSeconds: 60 * 60 * 8,
  secureCookies: nodeEnv === 'production'
};

if (nodeEnv === 'production' && (!process.env.AUTH_SECRET || process.env.AUTH_SECRET.length < 32)) {
  throw new Error('AUTH_SECRET deve existir e ter pelo menos 32 caracteres em produção.');
}
