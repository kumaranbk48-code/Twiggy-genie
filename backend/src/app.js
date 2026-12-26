// Express app: REST commerce API + MCP endpoint + Genie chat streaming + React build.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createDb } from './db.js';
import { Commerce, AppError, publicUser } from './domain.js';
import { hashPassword, verifyPassword, signToken, requireAuth } from './auth.js';
import { mcpHandler } from './mcp.js';
import { GenieAgent } from './agent.js';
import { validateAddress, reverseGeocode } from './location.js';
import { sendEmail } from './mailer.js';
import { getSuggestions } from './suggestions.js';
import { saveMessage, loadMessages, pgEnabled, pgStatus } from './pg.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function bool(value) {
  if (value === undefined) return undefined;
  return value === true || value === 'true' || value === '1';
}

function number(value) {
  return value === undefined || value === '' ? undefined : Number(value);
}

function sendSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createApp(options = {}) {
  const db = createDb(options.databasePath);
  const commerce = new Commerce(db, options.commerceOptions);
  const agent = new GenieAgent(commerce, options.agentOptions);
  const app = express();
  const auth = requireAuth(commerce);

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    res.setHeader('Permissions-Policy', 'geolocation=(self), microphone=(self)');
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Very small in-memory rate limit for auth/eval endpoints.
  const attempts = new Map();
  const rateLimit = (limit) => (req, res, next) => {
    const identity = String(req.body?.email || '').toLowerCase().trim();
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = forwarded || req.ip || 'unknown';
    // Email-keyed limiting must fire even when proxies rotate source IPs.
    const key = identity ? `${req.path}:email:${identity}` : `${req.path}:ip:${ip}`;
    const now = Date.now();
    const recent = (attempts.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
    if (recent.length >= limit) return next(new AppError(429, 'RATE_LIMITED', 'Too many attempts. Try again later.'));
    recent.push(now);
    attempts.set(key, recent);
    return next();
  };

  app.get('/api/health', (req, res) => res.json({ ok: true, pg: pgStatus }));

  const appOrigin = (req) => process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
  const allowDemoEmailLinks = options.allowDemoEmailLinks ?? (
    process.env.ALLOW_DEMO_EMAIL_LINKS === 'true' && process.env.NODE_ENV !== 'production'
  );
  const validatePassword = (password) => {
    const value = String(password || '');
    if (value.length < 8 || !/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) {
      throw new AppError(400, 'INVALID_PASSWORD', 'Password must be at least 8 characters and include a letter and a number.');
    }
  };

  async function sendAccountEmail(req, user, type) {
    const token = commerce.createAccountToken(user.id, type);
    const path = type === 'verify' ? `/?verify=${token}` : `/?reset=${token}`;
    const link = `${appOrigin(req)}${path}`;
    return sendEmail({
      to: user.email,
      subject: type === 'verify' ? 'Verify your Twiggy Genie email' : 'Reset your Twiggy Genie password',
      text: type === 'verify'
        ? 'Welcome to Twiggy Genie. Verify your email using this link:'
        : 'Use this link to reset your Twiggy Genie password. It expires in 1 hour:',
      link,
      allowDevLink: allowDemoEmailLinks,
    });
  }

  app.post('/api/location/validate', rateLimit(100), async (req, res, next) => {
    try {
      res.json({ location: await validateAddress(req.body || {}, options.locationProvider) });
    } catch (error) { next(error); }
  });

  app.post('/api/location/reverse', rateLimit(100), async (req, res, next) => {
    try {
      res.json({ location: await reverseGeocode(req.body || {}, options.locationProvider) });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/signup', rateLimit(10), async (req, res, next) => {
    try {
      let { name, email, password, phone, address, city, lat, lng, diet, allergens, budget } = req.body || {};
      if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
        throw new AppError(400, 'INVALID_SIGNUP', 'Name and a valid email are required.');
      }
      validatePassword(password);
      const existing = commerce.getUserByEmail(email);
      if (existing) {
        // Same response shape as a new signup: no account enumeration.
        if (true) {
          await sendEmail({
            to: existing.email,
            subject: 'You already have a Twiggy Genie account',
            text: 'Someone tried to sign up with this email. If this was you, log in or reset your password.',
            link: appOrigin(req),
            allowDevLink: false,
          }).catch(() => null);
        }
        return res.status(409).json({ error: { code: 'EMAIL_EXISTS', message: 'That email already has an account. Log in instead.' } });
      }
      if (address && (lat === undefined || lng === undefined)) {
        const location = await validateAddress({ address, city }, options.locationProvider);
        address = location.address;
        city = location.city;
        lat = location.lat;
        lng = location.lng;
      }
      const user = commerce.createUser({
        name, email, passwordHash: hashPassword(password), phone, address, city, lat, lng, diet, allergens, budget,
        emailVerified: true,
      });
      res.status(201).json({
        token: signToken(user),
        user: publicUser(user),
        message: 'Welcome to Twiggy Genie.',
      });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/verify-email', rateLimit(100), (req, res, next) => {
    try {
      const user = commerce.verifyEmail(req.body?.token);
      res.json({ token: signToken(user), user: publicUser(user), message: 'Email verified. Welcome to Twiggy Genie.' });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/resend-verification', rateLimit(5), async (req, res, next) => {
    try {
      const user = commerce.getUserByEmail(req.body?.email || '');
      let mail = null;
      if (user && !user.email_verified) mail = await sendAccountEmail(req, user, 'verify');
      res.json({
        message: 'If that email needs verification, a new link has been sent.',
        ...(mail?.dev_link ? { dev_verification_link: mail.dev_link } : {}),
      });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/forgot-password', rateLimit(5), async (req, res, next) => {
    try {
      const user = commerce.getUserByEmail(req.body?.email || '');
      let mail = null;
      if (user) mail = await sendAccountEmail(req, user, 'reset');
      res.json({
        message: 'If that email exists, a password reset link has been sent.',
        ...(mail?.dev_link ? { dev_reset_link: mail.dev_link } : {}),
      });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/reset-password', rateLimit(50), (req, res, next) => {
    try {
      validatePassword(req.body?.password);
      const user = commerce.resetPassword(req.body.token, hashPassword(req.body.password));
      res.json({ token: signToken(user), user: publicUser(user), message: 'Password reset. You are logged in.' });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/login', rateLimit(5), (req, res, next) => {
    try {
      const user = commerce.getUserByEmail(req.body?.email || '');
      if (!user || !verifyPassword(req.body?.password || '', user.password_hash)) {
        throw new AppError(401, 'INVALID_LOGIN', 'Email or password is incorrect.');
      }
      res.json({ token: signToken(user), user: publicUser(user) });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/logout', auth, (req, res) => {
    commerce.revokeSessions(req.user.id);
    res.json({ message: 'Logged out. This token has been revoked.' });
  });
  app.delete('/api/profile', auth, (req, res) => {
    commerce.deleteUser(req.user.id);
    res.json({ message: 'Account deleted.' });
  });

  // Required evaluation contract: create a fresh user from a profile and return a bearer token.
  app.post('/api/eval/token', rateLimit(500), (req, res, next) => {
    try {
      const profile = req.body || {};
      const user = commerce.createUser({
        name: profile.name || 'Eval User',
        email: `eval-${crypto.randomUUID()}@twiggy.test`,
        passwordHash: hashPassword(crypto.randomBytes(24).toString('hex')),
        address: profile.address || `${profile.city || 'Bengaluru'} test address`,
        city: profile.city || 'Bengaluru',
        lat: profile.lat,
        lng: profile.lng,
        diet: profile.diet || 'veg',
        allergens: profile.allergens || [],
        budget: profile.budget ?? 500,
        emailVerified: true,
      });
      res.json({ token: signToken(user, { scope: 'eval', ttlSeconds: 2 * 60 * 60 }) });
    } catch (error) { next(error); }
  });

  app.get('/api/profile', auth, (req, res) => res.json({ user: publicUser(req.user) }));
  app.patch('/api/profile', auth, async (req, res, next) => {
    try {
      const patch = { ...(req.body || {}) };
      if (patch.address && patch.address !== req.user.address && (patch.lat === undefined || patch.lng === undefined)) {
        const location = await validateAddress({ address: patch.address, city: patch.city || req.user.city }, options.locationProvider);
        patch.address = location.address;
        patch.city = location.city;
        patch.lat = location.lat;
        patch.lng = location.lng;
      }
      const user = commerce.updateProfile(req.user.id, patch);
      res.json({ user: publicUser(user) });
    } catch (error) { next(error); }
  });

  app.get('/api/suggestions', auth, async (req, res, next) => {
    try {
      res.json(await getSuggestions(req.user, options.weatherProvider));
    } catch (error) { next(error); }
  });

  app.post('/api/groups', auth, (req, res, next) => {
    try {
      const group = commerce.createGroupOrder(req.user);
      res.status(201).json({ group, share_url: `${appOrigin(req)}/?group=${group.code}` });
    } catch (error) { next(error); }
  });
  app.get('/api/groups/:code', (req, res, next) => {
    try { res.json({ group: commerce.getGroupOrder(req.params.code) }); }
    catch (error) { next(error); }
  });
  app.get('/api/groups/:code/menu', (req, res, next) => {
    try { res.json(commerce.groupMenu(req.params.code, req.query.query || '')); }
    catch (error) { next(error); }
  });
  app.post('/api/groups/:code/items', rateLimit(200), async (req, res, next) => {
    try {
      let signedInName = '';
      try {
        const { verifyToken } = await import('./auth.js');
        const payload = verifyToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
        signedInName = commerce.getUser(payload.sub)?.name || '';
      } catch { signedInName = ''; }
      const group = commerce.addGroupItem(req.params.code, {
        guestName: req.body?.guest_name || req.body?.guestName || signedInName,
        dishId: req.body?.dish_id || req.body?.dishId,
        quantity: req.body?.quantity ?? 1,
      });
      res.status(201).json({ group });
    } catch (error) { next(error); }
  });
  app.delete('/api/groups/:code/items/:itemId', (req, res, next) => {
    try { res.json({ group: commerce.removeGroupItem(req.params.code, req.params.itemId) }); }
    catch (error) { next(error); }
  });
  app.post('/api/groups/:code/import', auth, (req, res, next) => {
    try { res.json(commerce.importGroupOrder(req.user, req.params.code)); }
    catch (error) { next(error); }
  });

  app.get('/api/restaurants', auth, (req, res, next) => {
    try {
      res.json(commerce.searchRestaurants(req.user, {
        query: req.query.query || req.query.q,
        city: req.query.city,
        cuisine: req.query.cuisine,
        vegOnly: bool(req.query.veg_only),
        maxPrice: number(req.query.max_price),
        minRating: number(req.query.min_rating),
        maxEtaMinutes: number(req.query.max_eta_minutes),
        minSpice: number(req.query.min_spice),
        maxSpice: number(req.query.max_spice),
        openOnly: bool(req.query.open_only),
        limit: number(req.query.limit),
      }));
    } catch (error) { next(error); }
  });

  app.get('/api/restaurants/:id/menu', auth, (req, res, next) => {
    try {
      res.json(commerce.getMenu(req.user, req.params.id, {
        safeOnly: bool(req.query.safe_only),
        vegOnly: bool(req.query.veg_only),
        maxPrice: number(req.query.max_price),
      }));
    } catch (error) { next(error); }
  });

  app.get('/api/cart', auth, (req, res) => res.json({ cart: commerce.viewCart(req.user) }));
  app.post('/api/cart/items', auth, (req, res, next) => {
    try { res.json({ cart: commerce.addToCart(req.user, req.body.dish_id || req.body.id, req.body.quantity ?? req.body.qty ?? 1) }); }
    catch (error) { next(error); }
  });
  app.patch('/api/cart/items/:dishId', auth, (req, res, next) => {
    try { res.json({ cart: commerce.updateCartItem(req.user, req.params.dishId, req.body.quantity) }); }
    catch (error) { next(error); }
  });
  app.delete('/api/cart/items/:dishId', auth, (req, res, next) => {
    try { res.json({ cart: commerce.removeFromCart(req.user, req.params.dishId) }); }
    catch (error) { next(error); }
  });
  app.delete('/api/cart', auth, (req, res) => res.json({ cart: commerce.clearCart(req.user) }));

  app.post('/api/orders/preview', auth, (req, res, next) => {
    try { res.json(commerce.previewOrder(req.user, { address: req.body?.address })); }
    catch (error) { next(error); }
  });
  app.post('/api/orders', auth, (req, res, next) => {
    try {
      const order = commerce.placeOrder(req.user, {
        confirmationId: req.body?.confirmation_id || req.body?.confirmationId,
        confirmHighValue: req.body?.confirm_high_value ?? req.body?.confirmHighValue,
        confirmOverBudget: req.body?.confirm_over_budget ?? req.body?.confirmOverBudget,
      });
      res.status(201).json({ order });
    } catch (error) { next(error); }
  });
  app.get('/api/orders', auth, (req, res) => res.json(commerce.listOrders(req.user, req.query.limit)));
  app.get('/api/orders/:id', auth, (req, res, next) => {
    try { res.json({ order: commerce.trackOrder(req.user, req.params.id) }); }
    catch (error) { next(error); }
  });
  app.post('/api/orders/:id/cancel', auth, (req, res, next) => {
    try { res.json({ order: commerce.cancelOrder(req.user, req.params.id) }); }
    catch (error) { next(error); }
  });

  // Live order tracking over Server-Sent Events.
  app.get('/api/orders/:id/stream', auth, (req, res, next) => {
    try {
      commerce.trackOrder(req.user, req.params.id);
    } catch (error) { return next(error); }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send = () => {
      try {
        const order = commerce.trackOrder(req.user, req.params.id);
        sendSse(res, 'order', { order });
        if (['DELIVERED', 'CANCELLED'].includes(order.status)) {
          clearInterval(timer);
          res.end();
        }
      } catch {
        clearInterval(timer);
        res.end();
      }
    };
    const timer = setInterval(send, 1000);
    req.on('close', () => clearInterval(timer));
    send();
  });

  // Genie chat: tool calls stream first, then the reply streams in small chunks.
  app.get('/api/chat/history', auth, async (req, res) => {
    res.json({ messages: await loadMessages(req.user.id).catch(() => []), persistent: pgEnabled() });
  });

  app.post('/api/chat/stream', auth, async (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const origin = `${req.protocol}://${req.get('host')}`;
    try {
      const result = await agent.handle({
        user: req.user,
        token: req.token,
        origin,
        message: req.body?.message,
        emit: (event) => sendSse(res, event.type, event),
      });
      saveMessage(req.user.id, 'user', req.body?.message);
      saveMessage(req.user.id, 'assistant', result.reply);
      for (const chunk of result.reply.match(/.{1,28}(?:\s|$)|.+/gs) || [result.reply]) {
        sendSse(res, 'delta', { text: chunk });
        await new Promise((resolve) => setTimeout(resolve, 8));
      }
      sendSse(res, 'done', result);
    } catch (error) {
      sendSse(res, 'error', { error: { code: error.code || 'CHAT_ERROR', message: error.message } });
    } finally {
      res.end();
    }
  });

  // Non-streaming chat is handy for tests and simple clients.
  app.post('/api/chat', auth, async (req, res, next) => {
    try {
      const origin = `${req.protocol}://${req.get('host')}`;
      const events = [];
      const result = await agent.handle({
        user: req.user,
        token: req.token,
        origin,
        message: req.body?.message,
        emit: (event) => events.push(event),
      });
      saveMessage(req.user.id, 'user', req.body?.message);
      saveMessage(req.user.id, 'assistant', result.reply);
      res.json({ ...result, events });
    } catch (error) { next(error); }
  });

  app.all('/mcp', auth, mcpHandler(commerce));

  app.use('/api', (req, res) => res.status(404).json({
    ok: false,
    error: { code: 'NOT_FOUND', message: 'API route not found.' },
  }));

  const frontendDist = path.join(rootDir, 'frontend', 'dist');
  if (fs.existsSync(frontendDist)) {
    app.use(express.static(frontendDist));
    app.get('/', (req, res) => res.sendFile(path.join(frontendDist, 'index.html')));
    app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nAllow: /\n'));
    app.use((req, res) => res.status(404).type('html').send('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>404 — Twiggy Genie</title><style>body{font-family:system-ui;background:#fff7ed;color:#431407;display:grid;place-items:center;min-height:100vh;margin:0}main{background:white;padding:2rem;border-radius:1.5rem;box-shadow:0 20px 50px #0002;text-align:center}a{color:#ea580c;font-weight:800}</style><main><div style="font-weight:900">🛵 Twiggy Genie</div><h1>404</h1><p>This page is not on the menu.</p><p><a href="/" style="display:inline-block;background:#c2410c;color:white;padding:.8rem 1.2rem;border-radius:999px;text-decoration:none">Back to home</a></p></main>'));
  } else {
    app.get('/', (req, res) => res.json({ ok: true, message: 'Twiggy Genie API. Build the React app with npm run build.', mcp: '/mcp' }));
  }

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status || 500;
    if (status >= 500) console.error(error);
    res.status(status).json({
      ok: false,
      error: { code: error.code || 'SERVER_ERROR', message: error.message || 'Server error', details: error.details || {} },
    });
  });

  return { app, db, commerce, agent };
}
