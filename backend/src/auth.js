// Small, readable auth: scrypt password hashing + signed bearer tokens (JWT shape).
import crypto from 'node:crypto';
import { AppError } from './domain.js';

const SECRET = process.env.AUTH_SECRET || 'dev-only-change-me-in-production';
const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, expected] = String(stored || '').split(':');
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(String(password), salt, 64);
  const expectedBuffer = Buffer.from(expected, 'hex');
  return actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer);
}

function base64Url(value) {
  return Buffer.from(value).toString('base64url');
}

export function signToken(user, options = {}) {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    sub: user.id,
    email: user.email,
    ver: user.token_version || 0,
    ...(options.scope ? { scope: options.scope } : {}),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + (options.ttlSeconds || TOKEN_TTL_SECONDS),
  }));
  const signature = crypto.createHmac('sha256', SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

export function verifyToken(token) {
  const [header, payload, signature] = String(token || '').split('.');
  if (!header || !payload || !signature) throw new AppError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
  const expected = crypto.createHmac('sha256', SECRET).update(`${header}.${payload}`).digest('base64url');
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) {
    throw new AppError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
  }
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
  }
  if (!data.sub || data.exp <= Math.floor(Date.now() / 1000)) {
    throw new AppError(401, 'TOKEN_EXPIRED', 'Your session expired. Log in again.');
  }
  return data;
}

export function requireAuth(commerce) {
  return (req, res, next) => {
    try {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const payload = verifyToken(token);
      const user = commerce.getUser(payload.sub);
      if (!user || (payload.ver || 0) !== (user.token_version || 0)) {
        throw new AppError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
      }
      if (payload.scope === 'eval') {
        const allowed = req.path === '/mcp' || req.path.startsWith('/api/chat');
        if (!allowed) throw new AppError(403, 'EVAL_TOKEN_SCOPE', 'Eval tokens can only be used for MCP and Genie chat.');
      }
      req.user = user;
      req.token = token;
      next();
    } catch (error) {
      next(error);
    }
  };
}
