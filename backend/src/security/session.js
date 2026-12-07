const crypto = require('node:crypto');
const { authSecret, secureCookies, sessionTtlSeconds } = require('../config/env');

const COOKIE_NAME = 'paynexa_session';

function sign(value) {
  return crypto.createHmac('sha256', authSecret).update(value).digest('base64url');
}

function createSession(user) {
  const payload = Buffer.from(JSON.stringify({
    id: user.id,
    v: user.token_version,
    exp: Math.floor(Date.now() / 1000) + sessionTtlSeconds,
    nonce: crypto.randomBytes(16).toString('base64url')
  })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function parseSession(token) {
  if (!token || typeof token !== 'string') return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = sign(payload);
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!value.id || !Number.isInteger(value.v) || value.exp < Math.floor(Date.now() / 1000)) return null;
    return value;
  } catch {
    return null;
  }
}

function readCookie(request) {
  const header = request.headers.cookie || '';
  const entry = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE_NAME}=`));
  return entry ? decodeURIComponent(entry.slice(COOKIE_NAME.length + 1)) : null;
}

function setSessionCookie(response, token) {
  const attributes = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${sessionTtlSeconds}`,
    'HttpOnly',
    'SameSite=Strict'
  ];
  if (secureCookies) attributes.push('Secure');
  response.setHeader('Set-Cookie', attributes.join('; '));
}

function clearSessionCookie(response) {
  response.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secureCookies ? '; Secure' : ''}`);
}

module.exports = { createSession, parseSession, readCookie, setSessionCookie, clearSessionCookie };
