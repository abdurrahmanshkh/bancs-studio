import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import express from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppError } from '../shared/contracts.js';

const nonce = () => randomBytes(32).toString('base64url');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const bootstrap = z.object({ secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();

export function clientSecurity(host: string) {
  const cookieName = `bancs_session_${host.split(':').at(-1)}`;
  const origin = `http://${host}`;
  const secret = nonce();
  const launchExpires = Date.now() + 120_000;
  const sessions = new Map<string, { expiresAt: number; csrf: string }>();
  let consumed = false;
  function identify(req: IncomingMessage) {
    const cookie = req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(cookieName + '='));
    const session = cookie ? sessions.get(cookie.slice(cookieName.length + 1)) : null;
    return session && session.expiresAt > Date.now() ? session : null;
  }
  function validHost(req: IncomingMessage) { return req.headers.host === host; }
  function validOrigin(req: IncomingMessage) { return req.headers.origin === origin; }
  const router = express.Router();
  router.use((req, res, next) => {
    if (!validHost(req)) return next(new AppError('Invalid request host.', 403, 'INVALID_HOST'));
    if (req.headers.origin !== undefined && !validOrigin(req)) return next(new AppError('Invalid request origin.', 403, 'INVALID_ORIGIN'));
    const scriptNonce = nonce();
    res.locals.scriptNonce = scriptNonce;
    res.set({
      'Content-Security-Policy': `default-src 'none'; script-src 'self' 'nonce-${scriptNonce}'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self' ws://${host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cross-Origin-Opener-Policy': 'same-origin',
    });
    next();
  });
  router.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.post('/api/session/bootstrap', express.json({ limit: '2kb' }), (req, res) => {
    if (!validOrigin(req)) throw new AppError('Invalid request origin.', 403, 'INVALID_ORIGIN');
    const parsed = bootstrap.safeParse(req.body);
    if (!parsed.success || consumed || Date.now() > launchExpires || !same(parsed.data.secret, secret)) {
      throw new AppError('Launch authorization expired. Restart BaNCS Studio to open a new local session.', 401, 'BOOTSTRAP_DENIED');
    }
    consumed = true;
    const sessionId = nonce();
    const csrf = nonce();
    sessions.set(sessionId, { csrf, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
    res.cookie(cookieName, sessionId, { httpOnly: true, sameSite: 'strict', path: '/' });
    res.json({ csrf });
  });
  router.use('/api', (req, _res, next) => {
    const session = identify(req);
    if (!session) return next(new AppError('A local session is required.', 401, 'SESSION_REQUIRED'));
    if (req.method !== 'GET' && req.method !== 'HEAD' && (!validOrigin(req) || req.headers['x-bancs-csrf'] !== session.csrf)) {
      return next(new AppError('Request confirmation expired. Reload BaNCS Studio.', 403, 'CSRF_INVALID'));
    }
    next();
  });
  router.get('/api/session', (req: Request, res: Response) => res.json({ csrf: identify(req)?.csrf }));
  function refreshTokens() { for (const session of sessions.values()) session.csrf = nonce(); }
  return { router, origin, secret, refreshTokens, allowUpgrade: (req: IncomingMessage) =>
    req.url === '/events' && validHost(req) && validOrigin(req) && Boolean(identify(req)) };
}
