import express from 'express';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import PDFDocument from 'pdfkit';
import Razorpay from 'razorpay';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { pool, initializeDatabase, transaction } from './db.js';
import {
  HttpError, clientFields, projectFields, taskFields, entryFields,
  idParam, moneyNumber, clientDto, projectDto, taskDto, entryDto, invoiceDto,
  clientSelect, projectSelect,
} from './helpers.js';

const app = express();
const port = Number(process.env.PORT || 3001);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) throw new Error('JWT_SECRET must be configured with at least 32 characters.');
const legacyKeyId = process.env.RAZORPAY_KEY_ID || '';
const legacyKeySecret = process.env.RAZORPAY_KEY_SECRET || '';
const razorpayConfig = {
  test: {
    keyId: process.env.RAZORPAY_TEST_KEY_ID || (legacyKeyId.startsWith('rzp_test_') ? legacyKeyId : ''),
    keySecret: process.env.RAZORPAY_TEST_KEY_SECRET || (legacyKeyId.startsWith('rzp_test_') ? legacyKeySecret : ''),
    webhookSecret: process.env.RAZORPAY_TEST_WEBHOOK_SECRET || '',
    planId: process.env.RAZORPAY_PRO_PLAN_ID_TEST || '',
  },
  live: {
    keyId: process.env.RAZORPAY_LIVE_KEY_ID || (legacyKeyId.startsWith('rzp_live_') ? legacyKeyId : ''),
    keySecret: process.env.RAZORPAY_LIVE_KEY_SECRET || (legacyKeyId.startsWith('rzp_live_') ? legacyKeySecret : ''),
    webhookSecret: process.env.RAZORPAY_LIVE_WEBHOOK_SECRET || '',
    planId: process.env.RAZORPAY_PRO_PLAN_ID_LIVE || '',
  },
};
const proMonthlyPrice = Number(process.env.PRO_MONTHLY_PRICE_INR || 499);
if (!Number.isFinite(proMonthlyPrice) || proMonthlyPrice < 1 || proMonthlyPrice > 100000) throw new Error('PRO_MONTHLY_PRICE_INR must be between 1 and 100000.');
const razorpayFor = mode => {
  const config = razorpayConfig[mode];
  return config?.keyId && config?.keySecret ? new Razorpay({ key_id: config.keyId, key_secret: config.keySecret }) : null;
};

app.disable('x-powered-by');
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: { directives: {
    scriptSrc: ["'self'", 'https://checkout.razorpay.com'],
    connectSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
    frameSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
    imgSrc: ["'self'", 'data:', 'https://*.razorpay.com'],
    fontSrc: ["'self'", 'data:', 'https://*.razorpay.com'],
    formAction: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
  } },
}));
app.use(cors({ origin: process.env.WEB_ORIGIN || 'http://localhost:5173', credentials: true }));
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

for (const mode of ['test', 'live']) {
  app.post(`/api/razorpay/webhook/${mode}`, express.raw({ type: 'application/json' }), asyncRoute(async (req, res) => {
    await processRazorpayWebhook(mode, req.body, req.get('x-razorpay-signature'), req.get('x-razorpay-event-id'));
    res.json({ received: true });
  }));
}

app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());
if (process.env.NODE_ENV !== 'production') {
  app.use((req, res, next) => {
    res.on('finish', () => console.log(`${req.method} ${req.path} ${res.statusCode}`));
    next();
  });
}

const rateLimitOptions = { standardHeaders: 'draft-8', legacyHeaders: false, skipSuccessfulRequests: true };
const loginLimiter = rateLimit({ ...rateLimitOptions, windowMs: 15 * 60 * 1000, limit: 10 });
const registerLimiter = rateLimit({ ...rateLimitOptions, windowMs: 60 * 60 * 1000, limit: 5, skipSuccessfulRequests: false });
// Provider calls create billable resources, so cap them separately from ordinary CRUD.
const subscriptionCheckoutLimiter = rateLimit({ ...rateLimitOptions, windowMs: 60 * 60 * 1000, limit: 5, skipSuccessfulRequests: false });
const invoiceOrderLimiter = rateLimit({ ...rateLimitOptions, windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: false });
const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/',
  maxAge: 7 * 24 * 60 * 60 * 1000,
};
const body = (schema, value) => schema.parse(value);
const isoDate = d => d instanceof Date ? d.toISOString().slice(0, 10) : d;
const userIdOf = req => req.userId;
const datasetModeOf = req => req.datasetMode;
const scopedProjectSelect = projectSelect.replace('t.project_id=p.id AND t.user_id=p.user_id', 't.project_id=p.id AND t.user_id=p.user_id AND t.dataset_mode=p.dataset_mode');

function sessionToken(user) {
  return jwt.sign({ sub: user.id }, jwtSecret, { expiresIn: '7d', issuer: 'freelanceflow' });
}
function setSession(res, user) {
  res.cookie('ff_session', sessionToken(user), cookieOptions);
}
function clearSession(res) {
  res.clearCookie('ff_session', { ...cookieOptions, maxAge: undefined });
}
function requireAuth(req, res, next) {
  const token = req.cookies.ff_session || (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return next(new HttpError(401, 'Sign in to continue.'));
  try {
    const payload = jwt.verify(token, jwtSecret, { issuer: 'freelanceflow' });
    req.userId = payload.sub;
    return next();
  } catch {
    clearSession(res);
    return next(new HttpError(401, 'Your session has expired. Sign in again.'));
  }
}
const loadWorkspaceMode = asyncRoute(async (req, _res, next) => {
  const result = await pool.query('SELECT billing_mode FROM users WHERE id=$1', [userIdOf(req)]);
  if (!result.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  req.datasetMode = result.rows[0].billing_mode === 'demo' ? 'demo' : 'live';
  next();
});
const auth = [requireAuth, loadWorkspaceMode];

function validHmacHex(key, message, signature) {
  if (!signature || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', key).update(message).digest();
  const received = Buffer.from(signature, 'hex');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

async function processRazorpayWebhook(mode, rawBody, signature, eventId) {
  const config = razorpayConfig[mode];
  if (!config?.webhookSecret) throw new HttpError(503, 'Razorpay webhook is not configured for this mode.');
  if (!Buffer.isBuffer(rawBody) || !validHmacHex(config.webhookSecret, rawBody, signature)) {
    throw new HttpError(400, 'Invalid Razorpay webhook signature.');
  }
  if (!eventId || eventId.length > 200) throw new HttpError(400, 'Razorpay event ID is missing.');
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); }
  catch { throw new HttpError(400, 'Invalid Razorpay webhook payload.'); }
  const subscription = event.payload?.subscription?.entity;
  await transaction(async client => {
    const inserted = await client.query('INSERT INTO razorpay_webhook_events(mode,event_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING event_id', [mode,eventId]);
    if (!inserted.rowCount || !subscription) return;
    const createdAt = Number(event.created_at || Math.floor(Date.now() / 1000));
    const status = subscription.status || 'unknown';
    const revoke = ['halted','cancelled','paused','completed','expired'].includes(status);
    await client.query(`UPDATE users SET razorpay_subscription_status=$1,
      plan=CASE WHEN $2 THEN 'pro' WHEN $3 THEN 'free' ELSE plan END,
      razorpay_event_created=$4,razorpay_cancel_at_cycle_end=CASE WHEN $3 THEN false ELSE razorpay_cancel_at_cycle_end END
      WHERE razorpay_subscription_mode=$5 AND razorpay_event_created <= $4 AND razorpay_subscription_id=$6`,
      [status,status === 'active',revoke,createdAt,mode,subscription.id]);
  });
}

app.get('/api/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, service: 'freelanceflow-api' });
}));

const registerSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.string().trim().email().max(200).transform(v => v.toLowerCase()),
  password: z.string().min(10).max(100),
});
const loginSchema = z.object({ email: z.string().trim().email().max(200).transform(v => v.toLowerCase()), password: z.string().min(1).max(100) });
app.post('/api/auth/register', registerLimiter, asyncRoute(async (req, res) => {
  const input = body(registerSchema, req.body);
  const hash = await bcrypt.hash(input.password, 12);
  let result;
  try {
    result = await pool.query('INSERT INTO users(name,email,password_hash) VALUES($1,$2,$3) RETURNING id,name,email,plan', [input.name, input.email, hash]);
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'An account with that email already exists.');
    throw error;
  }
  const user = result.rows[0];
  setSession(res, user);
  res.status(201).json({ user });
}));
app.post('/api/auth/login', loginLimiter, asyncRoute(async (req, res) => {
  const input = body(loginSchema, req.body);
  const result = await pool.query('SELECT id,name,email,plan,password_hash FROM users WHERE email=$1', [input.email]);
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(input.password, user.password_hash))) throw new HttpError(401, 'Email or password is incorrect.');
  setSession(res, user);
  const { password_hash: _passwordHash, ...safeUser } = user;
  res.json({ user: safeUser });
}));
app.post('/api/auth/logout', (_req, res) => { clearSession(res); res.status(204).end(); });
app.get('/api/auth/me', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT id,name,email,plan FROM users WHERE id=$1', [userIdOf(req)]);
  if (!result.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  res.json({ user: result.rows[0] });
}));

async function proPlanFor(mode, client) {
  const config = razorpayConfig[mode];
  if (config.planId) return config.planId;
  const stored = await client.query('SELECT plan_id FROM razorpay_plans WHERE mode=$1', [mode]);
  if (stored.rowCount) return stored.rows[0].plan_id;
  const gateway = razorpayFor(mode);
  if (!gateway) throw new HttpError(503, `Razorpay ${mode} keys are not configured.`);
  let created;
  try {
    created = await gateway.plans.create({
      period: 'monthly', interval: 1,
      item: { name: 'FreelanceFlow Pro', amount: Math.round(proMonthlyPrice * 100), currency: 'INR', description: 'FreelanceFlow Pro monthly subscription' },
    });
  } catch (error) {
    console.error('Razorpay plan creation failed:', error?.statusCode || error?.error?.code || 'provider error');
    throw new HttpError(502, 'Razorpay could not prepare the Pro plan. Check that subscriptions are enabled on this account.');
  }
  const saved = await client.query(`INSERT INTO razorpay_plans(mode,plan_id) VALUES($1,$2)
    ON CONFLICT(mode) DO UPDATE SET plan_id=razorpay_plans.plan_id RETURNING plan_id`, [mode,created.id]);
  return saved.rows[0].plan_id;
}

app.get('/api/billing/status', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`SELECT plan,billing_mode,razorpay_subscription_id,razorpay_subscription_status,
    razorpay_subscription_mode,razorpay_cancel_at_cycle_end FROM users WHERE id=$1`, [userIdOf(req)]);
  if (!result.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  const account = result.rows[0];
  const configured = mode => Boolean(razorpayFor(mode) && razorpayConfig[mode].webhookSecret);
  res.json({
    plan: account.plan,
    mode: account.billing_mode,
    testAvailable: configured('test'),
    liveAvailable: configured('live'),
    invoicePaymentsConfigured: account.billing_mode === 'live' && Boolean(razorpayFor('live')),
    subscriptionStatus: account.razorpay_subscription_status,
    subscriptionMode: account.razorpay_subscription_mode,
    cancelAtCycleEnd: account.razorpay_cancel_at_cycle_end,
    price: { amount: proMonthlyPrice, currency: 'INR', interval: 'month' },
  });
}));

app.post('/api/billing/mode', auth, asyncRoute(async (req, res) => {
  const { mode } = body(z.object({ mode: z.enum(['demo','test','live']) }), req.body);
  const result = await pool.query(`SELECT plan,billing_mode,razorpay_subscription_status,razorpay_subscription_id,
    razorpay_subscription_mode FROM users WHERE id=$1`, [userIdOf(req)]);
  if (!result.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  const account = result.rows[0];
  const status = account.razorpay_subscription_status;
  const terminal = ['cancelled','completed','expired'].includes(status);
  const created = Boolean(account.razorpay_subscription_id) && status === 'created';
  if (account.plan === 'pro' && !terminal) {
    throw new HttpError(409, `This workspace has an active Pro entitlement${status ? ` (${status})` : ''}. Keep the current payment mode while Pro is active; use the plan screen to schedule cancellation first.`);
  }
  if (account.razorpay_subscription_id && !terminal && !created) {
    const state = status || 'unknown';
    const providerMode = account.razorpay_subscription_mode || account.billing_mode;
    throw new HttpError(409, `A Razorpay subscription is ${state} in ${providerMode} mode. To avoid interrupting a payment authorization, resolve that subscription before switching modes. No subscription was cancelled.`);
  }
  if (created && mode !== 'demo' && account.razorpay_subscription_mode !== mode) {
    throw new HttpError(409, `A created Razorpay subscription already exists in ${account.razorpay_subscription_mode || 'an unknown'} mode. Switch back to that mode to resume the same checkout, or use Demo to preview without creating another subscription.`);
  }
  if (mode !== 'demo' && (!razorpayFor(mode) || !razorpayConfig[mode].webhookSecret)) {
    throw new HttpError(503, `Razorpay ${mode} mode is not fully configured yet.`);
  }
  await pool.query(`UPDATE users SET billing_mode=$1,
    plan=CASE WHEN $2 AND razorpay_subscription_id IS NOT NULL THEN 'free' ELSE plan END
    WHERE id=$3`, [mode,terminal,userIdOf(req)]);
  res.json({ mode });
}));

app.post('/api/billing/subscription/checkout', auth, subscriptionCheckoutLimiter, asyncRoute(async (req, res) => {
  const result = await pool.query(`SELECT id,plan,billing_mode,razorpay_subscription_status,razorpay_subscription_id,
    razorpay_subscription_mode FROM users WHERE id=$1`, [userIdOf(req)]);
  if (!result.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  const account = result.rows[0];
  const mode = account.billing_mode;
  if (mode === 'demo') throw new HttpError(409, 'Demo mode never starts a payment. Switch to Test or Live mode to continue.');
  const gateway = razorpayFor(mode);
  if (!gateway || !razorpayConfig[mode].webhookSecret) throw new HttpError(503, `Razorpay ${mode} checkout is not fully configured.`);
  if (account.plan === 'pro' && account.razorpay_subscription_status === 'active') throw new HttpError(409, 'Pro is already active for this workspace.');
  const terminal = ['cancelled','completed','expired'].includes(account.razorpay_subscription_status);
  if (account.razorpay_subscription_id && account.razorpay_subscription_status === 'created') {
    if (account.razorpay_subscription_mode !== mode) {
      throw new HttpError(409, `A created Razorpay subscription already exists in ${account.razorpay_subscription_mode || 'an unknown'} mode. Switch to that mode to resume it; a second subscription will not be created.`);
    }
    return res.json({ subscription_id: account.razorpay_subscription_id, key_id: razorpayConfig[mode].keyId, mode, status: 'created', resumed: true });
  }
  if (account.razorpay_subscription_id && !terminal) {
    throw new HttpError(409, `A Razorpay subscription is ${account.razorpay_subscription_status || 'in an unknown state'} in ${account.razorpay_subscription_mode || 'an unknown'} mode. Resolve it before starting another checkout; a second subscription will not be created.`);
  }
  try {
    const planId = await proPlanFor(mode, pool);
    const subscription = await gateway.subscriptions.create({
      plan_id: planId, total_count: 120, quantity: 1, customer_notify: false,
      notes: { user_id: account.id, product: 'freelanceflow-pro', mode },
    });
    await pool.query(`UPDATE users SET razorpay_subscription_id=$1,razorpay_subscription_status=$2,
      razorpay_subscription_mode=$3,razorpay_event_created=0,razorpay_cancel_at_cycle_end=false
      WHERE id=$4 AND billing_mode=$3`, [subscription.id,subscription.status || 'created',mode,account.id]);
    res.status(201).json({ subscription_id: subscription.id, key_id: razorpayConfig[mode].keyId, mode, status: subscription.status || 'created' });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    console.error('Razorpay subscription creation failed:', error?.statusCode || error?.error?.code || 'provider error');
    throw new HttpError(502, 'Razorpay could not start the subscription. Check that the selected mode and plan are enabled.');
  }
}));

const subscriptionCallbackSchema = z.object({
  razorpay_payment_id: z.string().min(1).max(100),
  razorpay_subscription_id: z.string().min(1).max(100),
  razorpay_signature: z.string().regex(/^[a-f0-9]{64}$/i),
});
app.post('/api/billing/subscription/verify', auth, asyncRoute(async (req, res) => {
  const input = body(subscriptionCallbackSchema, req.body);
  const result = await pool.query(`SELECT id,billing_mode,plan,razorpay_subscription_id,razorpay_subscription_mode
    FROM users WHERE id=$1`, [userIdOf(req)]);
  if (!result.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  const account = result.rows[0];
  const mode = account.razorpay_subscription_mode;
  if (!mode || account.razorpay_subscription_id !== input.razorpay_subscription_id) throw new HttpError(400, 'Subscription does not match this workspace.');
  const gateway = razorpayFor(mode);
  if (!gateway || !validHmacHex(razorpayConfig[mode].keySecret, `${input.razorpay_payment_id}|${account.razorpay_subscription_id}`, input.razorpay_signature)) {
    throw new HttpError(400, 'Subscription payment signature is invalid.');
  }
  let subscription;
  try { subscription = await gateway.subscriptions.fetch(account.razorpay_subscription_id); }
  catch { throw new HttpError(502, 'Could not confirm subscription status with Razorpay.'); }
  const active = subscription.status === 'active';
  await pool.query(`UPDATE users SET razorpay_subscription_status=$1,plan=CASE WHEN $2 THEN 'pro' ELSE plan END
    WHERE id=$3 AND razorpay_subscription_id=$4 AND razorpay_subscription_mode=$5`,
    [subscription.status,active,account.id,subscription.id,mode]);
  res.json({ verified: true, status: subscription.status, plan: active ? 'pro' : account.plan });
}));

app.post('/api/billing/subscription/cancel', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`SELECT billing_mode,razorpay_subscription_id,razorpay_subscription_status
    FROM users WHERE id=$1`, [userIdOf(req)]);
  if (!result.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  const account = result.rows[0];
  if (!account.razorpay_subscription_id || account.razorpay_subscription_status !== 'active') throw new HttpError(409, 'There is no active subscription to cancel.');
  const gateway = razorpayFor(account.billing_mode);
  if (!gateway) throw new HttpError(503, 'Razorpay is not configured for this subscription.');
  try {
    await gateway.subscriptions.cancel(account.razorpay_subscription_id, { cancel_at_cycle_end: true });
    await pool.query('UPDATE users SET razorpay_cancel_at_cycle_end=true WHERE id=$1', [userIdOf(req)]);
    res.json({ cancellationScheduled: true });
  } catch (error) {
    console.error('Razorpay cancellation failed:', error?.statusCode || error?.error?.code || 'provider error');
    throw new HttpError(502, 'Razorpay could not schedule the cancellation. Try again later.');
  }
}));

const paymentCallbackSchema = z.object({
  razorpay_order_id: z.string().min(1).max(100),
  razorpay_payment_id: z.string().min(1).max(100),
  razorpay_signature: z.string().regex(/^[a-f0-9]{64}$/i),
});
app.post('/api/invoices/:id/create-order', auth, invoiceOrderLimiter, asyncRoute(async (req, res) => {
  const account = await pool.query('SELECT billing_mode FROM users WHERE id=$1', [userIdOf(req)]);
  if (account.rows[0]?.billing_mode !== 'live') throw new HttpError(409, 'Invoice payments are available only in Live mode. Demo and Test modes cannot charge clients.');
  const razorpay = razorpayFor('live');
  const razorpayKeyId = razorpayConfig.live.keyId;
  if (!razorpay) throw new HttpError(503, 'Razorpay Live checkout is not configured on the server.');
  const id = idParam(req.params.id);
  const result = await pool.query("SELECT id,number,amount,currency,status FROM invoices WHERE id=$1 AND user_id=$2 AND dataset_mode='live'", [id,userIdOf(req)]);
  if (!result.rowCount) throw new HttpError(404, 'Invoice not found.');
  const invoice = result.rows[0];
  if (invoice.status === 'Paid') throw new HttpError(409, 'This invoice is already paid.');
  const currency = invoice.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new HttpError(422, 'Invoice currency is not valid for Razorpay.');
  const amount = Math.round(Number(invoice.amount) * 100);
  if (!Number.isSafeInteger(amount) || amount < 100) throw new HttpError(422, 'Razorpay requires a payment of at least 100 paise.');
  try {
    const order = await razorpay.orders.create({
      amount, currency, receipt: invoice.number,
      notes: { invoice_id: invoice.id, user_id: userIdOf(req) },
    });
    const linked = await pool.query(`UPDATE invoices SET razorpay_order_id=$1,razorpay_order_mode='live'
      WHERE id=$2 AND user_id=$3 AND dataset_mode='live' AND status<>'Paid' RETURNING id`, [order.id,id,userIdOf(req)]);
    if (!linked.rowCount) throw new HttpError(409, 'This invoice was already paid. Reload the invoice list.');
    res.status(201).json({ order_id: order.id, amount: order.amount, currency: order.currency, key_id: razorpayKeyId });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    console.error('Razorpay order creation failed:', error?.statusCode || error?.error?.code || 'provider error');
    throw new HttpError(502, 'Razorpay could not create the payment order. Check that your account supports this invoice currency.');
  }
}));

app.post('/api/invoices/:id/verify-payment', auth, asyncRoute(async (req, res) => {
  const razorpay = razorpayFor('live');
  const razorpayKeySecret = razorpayConfig.live.keySecret;
  if (!razorpay) throw new HttpError(503, 'Razorpay Live checkout is not configured on the server.');
  const id = idParam(req.params.id);
  const input = body(paymentCallbackSchema, req.body);
  const invoiceResult = await pool.query("SELECT id,amount,currency,status,razorpay_order_id,razorpay_payment_id,razorpay_order_mode FROM invoices WHERE id=$1 AND user_id=$2 AND dataset_mode='live'", [id,userIdOf(req)]);
  if (!invoiceResult.rowCount) throw new HttpError(404, 'Invoice not found.');
  const invoice = invoiceResult.rows[0];
  if (invoice.razorpay_order_id !== input.razorpay_order_id || invoice.razorpay_order_mode !== 'live') throw new HttpError(400, 'Payment order does not match this invoice.');
  const expected = createHmac('sha256', razorpayKeySecret).update(`${input.razorpay_order_id}|${input.razorpay_payment_id}`).digest();
  const supplied = Buffer.from(input.razorpay_signature, 'hex');
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new HttpError(400, 'Payment signature is invalid.');
  if (invoice.status === 'Paid' && invoice.razorpay_payment_id === input.razorpay_payment_id) {
    return res.json({ verified: true, status: 'Paid', invoiceId: id });
  }
  let payment;
  try { payment = await razorpay.payments.fetch(input.razorpay_payment_id); }
  catch { throw new HttpError(502, 'Could not confirm payment status with Razorpay.'); }
  if (payment.order_id !== input.razorpay_order_id) throw new HttpError(400, 'Payment is not attached to this order.');
  if (payment.status !== 'captured') throw new HttpError(409, 'Payment has not been captured yet. The invoice remains unpaid.');
  if (payment.currency !== invoice.currency.trim().toUpperCase() || Number(payment.amount) !== Math.round(Number(invoice.amount) * 100)) {
    throw new HttpError(400, 'The captured payment amount does not match this invoice.');
  }
  const updated = await pool.query(`UPDATE invoices SET status='Paid',razorpay_payment_id=$1
    WHERE id=$2 AND user_id=$3 AND razorpay_order_id=$4 AND dataset_mode='live' AND status<>'Paid'
    RETURNING id`, [payment.id,id,userIdOf(req),input.razorpay_order_id]);
  if (!updated.rowCount) throw new HttpError(409, 'Invoice payment state changed; reload and check the invoice.');
  res.json({ verified: true, status: 'Paid', invoiceId: id });
}));

app.get('/api/data', auth, asyncRoute(async (req, res) => {
  const uid = userIdOf(req), mode = datasetModeOf(req);
  const [clients, projects, tasks, entries, invoices, timer] = await Promise.all([
    pool.query(`${clientSelect} WHERE user_id=$1 AND dataset_mode=$2 ORDER BY created_at`, [uid,mode]),
    pool.query(`${scopedProjectSelect} WHERE p.user_id=$1 AND p.dataset_mode=$2 GROUP BY p.id ORDER BY p.created_at DESC`, [uid,mode]),
    pool.query('SELECT id,project_id,title,due_date,done FROM tasks WHERE user_id=$1 AND dataset_mode=$2 ORDER BY done,due_date NULLS LAST,created_at DESC', [uid,mode]),
    pool.query('SELECT id,project_id,note,work_date,hours,hourly_rate,invoice_id FROM time_entries WHERE user_id=$1 AND dataset_mode=$2 ORDER BY work_date DESC,created_at DESC LIMIT 500', [uid,mode]),
    pool.query(`SELECT id,number,client_id,amount,currency,issued_at,due_at,
      CASE WHEN status <> 'Paid' AND due_at < CURRENT_DATE THEN 'Overdue' ELSE status END AS status,
      period_start,period_end FROM invoices WHERE user_id=$1 AND dataset_mode=$2 ORDER BY issued_at DESC,created_at DESC`, [uid,mode]),
    pool.query('SELECT user_id,project_id,note,hourly_rate,started_at FROM active_timers WHERE user_id=$1 AND dataset_mode=$2', [uid,mode]),
  ]);
  res.json({
    clients: clients.rows.map(clientDto), projects: projects.rows.map(projectDto), tasks: tasks.rows.map(taskDto),
    entries: entries.rows.map(entryDto), invoices: invoices.rows.map(invoiceDto),
    timer: timer.rows[0] ? { projectId: timer.rows[0].project_id, note: timer.rows[0].note, startedAt: new Date(timer.rows[0].started_at).getTime() } : null,
  });
}));

app.get('/api/clients', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`${clientSelect} WHERE user_id=$1 AND dataset_mode=$2 ORDER BY name`, [userIdOf(req),datasetModeOf(req)]);
  res.json(result.rows.map(clientDto));
}));
app.post('/api/clients', auth, asyncRoute(async (req, res) => {
  const input = body(z.object(clientFields), req.body);
  const uid = userIdOf(req);
  const result = await transaction(async client => {
    const account = await client.query('SELECT plan,billing_mode FROM users WHERE id=$1 FOR UPDATE', [uid]);
    if (!account.rowCount) throw new HttpError(401, 'Account not found.');
    const count = await client.query('SELECT count(*)::int AS count FROM clients WHERE user_id=$1 AND dataset_mode=$2', [uid,datasetModeOf(req)]);
    if (account.rows[0].plan === 'free' && account.rows[0].billing_mode !== 'demo' && count.rows[0].count >= 2) throw new HttpError(403, 'The Free plan includes up to two clients. Switch to Demo mode to try unlimited Pro features.');
    return client.query(`INSERT INTO clients(user_id,dataset_mode,name,contact,email,hourly_rate) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,contact,email,hourly_rate,color`, [uid,datasetModeOf(req),input.name,input.contact,input.email,input.hourlyRate]);
  });
  res.status(201).json(clientDto(result.rows[0]));
}));
app.put('/api/clients/:id', auth, asyncRoute(async (req, res) => {
  const id = idParam(req.params.id); const input = body(z.object(clientFields), req.body);
  const result = await pool.query(`UPDATE clients SET name=$4,contact=$5,email=$6,hourly_rate=$7,updated_at=now() WHERE user_id=$1 AND id=$2 AND dataset_mode=$3 RETURNING id,name,contact,email,hourly_rate,color`, [userIdOf(req),id,datasetModeOf(req),input.name,input.contact,input.email,input.hourlyRate]);
  if (!result.rowCount) throw new HttpError(404, 'Client not found.');
  res.json(clientDto(result.rows[0]));
}));
app.delete('/api/clients/:id', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`DELETE FROM clients c WHERE c.user_id=$1 AND c.id=$2 AND c.dataset_mode=$3
    AND NOT EXISTS(SELECT 1 FROM projects p WHERE p.user_id=c.user_id AND p.client_id=c.id AND p.dataset_mode=c.dataset_mode)
    AND NOT EXISTS(SELECT 1 FROM invoices i WHERE i.user_id=c.user_id AND i.client_id=c.id AND i.dataset_mode=c.dataset_mode) RETURNING c.id`, [userIdOf(req),idParam(req.params.id),datasetModeOf(req)]);
  if (!result.rowCount) throw new HttpError(409, 'Client not found or still linked to projects or invoices.');
  res.status(204).end();
}));

app.get('/api/projects', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`${scopedProjectSelect} WHERE p.user_id=$1 AND p.dataset_mode=$2 GROUP BY p.id ORDER BY p.created_at DESC`, [userIdOf(req),datasetModeOf(req)]);
  res.json(result.rows.map(projectDto));
}));
app.post('/api/projects', auth, asyncRoute(async (req, res) => {
  const input = body(z.object(projectFields), req.body); const uid = userIdOf(req);
  const result = await pool.query(`INSERT INTO projects(user_id,dataset_mode,client_id,name,status,budget,due_date)
    SELECT $1,$3,c.id,$4,$5,$6,$7 FROM clients c WHERE c.user_id=$1 AND c.id=$2 AND c.dataset_mode=$3
    RETURNING id,name,client_id,status,budget,due_date,color`, [uid,input.clientId,datasetModeOf(req),input.name,input.status,input.budget,input.dueDate]);
  if (!result.rowCount) throw new HttpError(404, 'Client not found.');
  res.status(201).json(projectDto({ ...result.rows[0], hours: 0 }));
}));
app.put('/api/projects/:id', auth, asyncRoute(async (req, res) => {
  const id = idParam(req.params.id); const input = body(z.object(projectFields), req.body); const uid = userIdOf(req);
  const result = await pool.query(`UPDATE projects p SET client_id=$4,name=$5,status=$6,budget=$7,due_date=$8,updated_at=now()
    FROM clients c WHERE p.user_id=$1 AND p.id=$2 AND p.dataset_mode=$3 AND c.user_id=$1 AND c.id=$4 AND c.dataset_mode=$3
    RETURNING p.id,p.name,p.client_id,p.status,p.budget,p.due_date,p.color`, [uid,id,datasetModeOf(req),input.clientId,input.name,input.status,input.budget,input.dueDate]);
  if (!result.rowCount) throw new HttpError(404, 'Project or client not found.');
  res.json(projectDto({ ...result.rows[0], hours: 0 }));
}));
app.delete('/api/projects/:id', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`DELETE FROM projects p WHERE p.user_id=$1 AND p.id=$2 AND p.dataset_mode=$3
    AND NOT EXISTS(SELECT 1 FROM time_entries t WHERE t.user_id=p.user_id AND t.project_id=p.id AND t.dataset_mode=p.dataset_mode)
    RETURNING p.id`, [userIdOf(req),idParam(req.params.id),datasetModeOf(req)]);
  if (!result.rowCount) throw new HttpError(409, 'Project not found or already has time entries.');
  res.status(204).end();
}));

app.get('/api/tasks', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT id,project_id,title,due_date,done FROM tasks WHERE user_id=$1 AND dataset_mode=$2 ORDER BY done,due_date NULLS LAST,created_at DESC', [userIdOf(req),datasetModeOf(req)]);
  res.json(result.rows.map(taskDto));
}));
app.post('/api/tasks', auth, asyncRoute(async (req, res) => {
  const input = body(z.object(taskFields), req.body); const uid = userIdOf(req);
  const result = await pool.query(`INSERT INTO tasks(user_id,dataset_mode,project_id,title,due_date,done)
    SELECT $1,$3,p.id,$4,$5,$6 FROM projects p WHERE p.user_id=$1 AND p.id=$2 AND p.dataset_mode=$3
    RETURNING id,project_id,title,due_date,done`, [uid,input.projectId,datasetModeOf(req),input.title,input.dueDate,input.done]);
  if (!result.rowCount) throw new HttpError(404, 'Project not found.');
  res.status(201).json(taskDto(result.rows[0]));
}));
app.put('/api/tasks/:id', auth, asyncRoute(async (req, res) => {
  const id = idParam(req.params.id); const input = body(z.object(taskFields), req.body);
  const result = await pool.query(`UPDATE tasks t SET project_id=$4,title=$5,due_date=$6,done=$7,updated_at=now()
    FROM projects p WHERE t.user_id=$1 AND t.id=$2 AND t.dataset_mode=$3 AND p.user_id=$1 AND p.id=$4 AND p.dataset_mode=$3
    RETURNING t.id,t.project_id,t.title,t.due_date,t.done`, [userIdOf(req),id,datasetModeOf(req),input.projectId,input.title,input.dueDate,input.done]);
  if (!result.rowCount) throw new HttpError(404, 'Task or project not found.');
  res.json(taskDto(result.rows[0]));
}));
app.delete('/api/tasks/:id', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('DELETE FROM tasks WHERE user_id=$1 AND id=$2 AND dataset_mode=$3 RETURNING id', [userIdOf(req),idParam(req.params.id),datasetModeOf(req)]);
  if (!result.rowCount) throw new HttpError(404, 'Task not found.');
  res.status(204).end();
}));

app.get('/api/time-entries', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT id,project_id,note,work_date,hours,hourly_rate,invoice_id FROM time_entries WHERE user_id=$1 AND dataset_mode=$2 ORDER BY work_date DESC,created_at DESC LIMIT 500', [userIdOf(req),datasetModeOf(req)]);
  res.json(result.rows.map(entryDto));
}));
app.post('/api/time-entries', auth, asyncRoute(async (req, res) => {
  const input = body(z.object(entryFields), req.body); const uid = userIdOf(req);
  const result = await pool.query(`INSERT INTO time_entries(user_id,dataset_mode,project_id,note,work_date,hours,hourly_rate)
    SELECT $1,$3,p.id,$4,$5,$6,c.hourly_rate FROM projects p JOIN clients c ON c.user_id=p.user_id AND c.id=p.client_id AND c.dataset_mode=p.dataset_mode
    WHERE p.user_id=$1 AND p.id=$2 AND p.dataset_mode=$3 RETURNING id,project_id,note,work_date,hours,hourly_rate,invoice_id`, [uid,input.projectId,datasetModeOf(req),input.note || 'Tracked work',input.date,input.hours]);
  if (!result.rowCount) throw new HttpError(404, 'Project not found.');
  res.status(201).json(entryDto(result.rows[0]));
}));
app.put('/api/time-entries/:id', auth, asyncRoute(async (req, res) => {
  const id = idParam(req.params.id); const input = body(z.object(entryFields), req.body); const uid = userIdOf(req);
  const result = await pool.query(`UPDATE time_entries t SET project_id=$4,note=$5,work_date=$6,hours=$7,hourly_rate=c.hourly_rate
    FROM projects p JOIN clients c ON c.user_id=p.user_id AND c.id=p.client_id AND c.dataset_mode=p.dataset_mode
    WHERE t.user_id=$1 AND t.id=$2 AND t.dataset_mode=$3 AND t.invoice_id IS NULL AND p.user_id=$1 AND p.id=$4 AND p.dataset_mode=$3
    RETURNING t.id,t.project_id,t.note,t.work_date,t.hours,t.hourly_rate,t.invoice_id`, [uid,id,datasetModeOf(req),input.projectId,input.note,input.date,input.hours]);
  if (!result.rowCount) throw new HttpError(409, 'Time entry not found, billed, or linked to an unavailable project.');
  res.json(entryDto(result.rows[0]));
}));
app.delete('/api/time-entries/:id', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('DELETE FROM time_entries WHERE user_id=$1 AND id=$2 AND dataset_mode=$3 AND invoice_id IS NULL RETURNING id', [userIdOf(req),idParam(req.params.id),datasetModeOf(req)]);
  if (!result.rowCount) throw new HttpError(409, 'Time entry not found or already billed.');
  res.status(204).end();
}));

app.get('/api/timer', auth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT project_id,note,started_at FROM active_timers WHERE user_id=$1 AND dataset_mode=$2', [userIdOf(req),datasetModeOf(req)]);
  const timer = result.rows[0];
  res.json({ timer: timer ? { projectId: timer.project_id, note: timer.note, startedAt: new Date(timer.started_at).getTime() } : null });
}));
app.post('/api/timer', auth, asyncRoute(async (req, res) => {
  const input = body(z.object({ projectId: z.string().uuid(), note: z.string().trim().max(500).optional().default('Focused work') }), req.body);
  const uid = userIdOf(req);
  const result = await pool.query(`INSERT INTO active_timers(user_id,dataset_mode,project_id,note,hourly_rate)
    SELECT $1,$3,p.id,$4,c.hourly_rate FROM projects p JOIN clients c ON c.user_id=p.user_id AND c.id=p.client_id AND c.dataset_mode=p.dataset_mode
    WHERE p.user_id=$1 AND p.id=$2 AND p.dataset_mode=$3 ON CONFLICT(user_id,dataset_mode) DO NOTHING
    RETURNING user_id,project_id,note,hourly_rate,started_at`, [uid,input.projectId,datasetModeOf(req),input.note || 'Focused work']);
  if (!result.rowCount) throw new HttpError(409, 'A timer is already running or the project is unavailable.');
  res.status(201).json({ timer: { projectId: result.rows[0].project_id, note: result.rows[0].note, startedAt: new Date(result.rows[0].started_at).getTime() } });
}));
app.post('/api/timer/stop', auth, asyncRoute(async (req, res) => {
  const entry = await transaction(async client => {
    const result = await client.query(`DELETE FROM active_timers WHERE user_id=$1 AND dataset_mode=$2
      RETURNING project_id,note,hourly_rate,started_at`, [userIdOf(req),datasetModeOf(req)]);
    if (!result.rowCount) throw new HttpError(404, 'No timer is running.');
    const timer = result.rows[0];
    const hours = Math.max(0.01, Math.round((Date.now() - new Date(timer.started_at).getTime()) / 36000) / 100);
    const saved = await client.query(`INSERT INTO time_entries(user_id,dataset_mode,project_id,note,work_date,hours,hourly_rate)
      VALUES($1,$2,$3,$4,CURRENT_DATE,$5,$6) RETURNING id,project_id,note,work_date,hours,hourly_rate,invoice_id`,
      [userIdOf(req),datasetModeOf(req),timer.project_id,timer.note || 'Tracked work',hours,timer.hourly_rate]);
    return entryDto(saved.rows[0]);
  });
  res.json({ entry });
}));

const invoiceCreateSchema = z.object({
  clientId: z.string().uuid(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
app.get('/api/invoices', auth, asyncRoute(async (req, res) => {
  const result = await pool.query(`SELECT id,number,client_id,amount,currency,issued_at,due_at,
      CASE WHEN status <> 'Paid' AND due_at < CURRENT_DATE THEN 'Overdue' ELSE status END AS status,
      period_start,period_end FROM invoices WHERE user_id=$1 AND dataset_mode=$2 ORDER BY issued_at DESC,created_at DESC`, [userIdOf(req),datasetModeOf(req)]);
  res.json(result.rows.map(invoiceDto));
}));
app.post('/api/invoices', auth, asyncRoute(async (req, res) => {
  const input = body(invoiceCreateSchema, req.body);
  if (input.endDate < input.startDate) throw new HttpError(400, 'The invoice end date must be on or after the start date.');
  const invoice = await transaction(async client => {
    const uid = userIdOf(req), mode = datasetModeOf(req);
    const rows = await client.query(`SELECT t.id,t.hours,t.hourly_rate FROM time_entries t
      JOIN projects p ON p.user_id=t.user_id AND p.id=t.project_id AND p.dataset_mode=t.dataset_mode
      WHERE t.user_id=$1 AND t.dataset_mode=$2 AND p.client_id=$3 AND t.invoice_id IS NULL AND t.work_date BETWEEN $4 AND $5
      FOR UPDATE OF t`, [uid,mode,input.clientId,input.startDate,input.endDate]);
    if (!rows.rowCount) throw new HttpError(422, 'No unbilled time entries were found for that client and date range.');
    const amount = moneyNumber(rows.rows.reduce((sum, row) => sum + Number(row.hours) * Number(row.hourly_rate), 0));
    const counter = await client.query('SELECT invoice_sequence FROM users WHERE id=$1 FOR UPDATE', [uid]);
    if (!counter.rowCount) throw new HttpError(401, 'Account not found.');
    const serial = counter.rows[0].invoice_sequence;
    await client.query('UPDATE users SET invoice_sequence=invoice_sequence+1 WHERE id=$1', [uid]);
    const number = `FF-${new Date().getUTCFullYear()}-${String(serial).padStart(4, '0')}`;
    const created = await client.query(`INSERT INTO invoices(user_id,dataset_mode,client_id,number,amount,due_at,period_start,period_end)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      RETURNING id,number,client_id,amount,currency,issued_at,due_at,status,period_start,period_end`,
      [uid,mode,input.clientId,number,amount,input.dueDate,input.startDate,input.endDate]);
    await client.query('UPDATE time_entries SET invoice_id=$4 WHERE user_id=$1 AND dataset_mode=$2 AND id=ANY($3::uuid[])', [uid,mode,rows.rows.map(row => row.id),created.rows[0].id]);
    return { ...invoiceDto(created.rows[0]), entryCount: rows.rowCount };
  });
  res.status(201).json(invoice);
}));
app.get('/api/invoices/:id/pdf', auth, asyncRoute(async (req, res) => {
  const account = await pool.query('SELECT plan,billing_mode FROM users WHERE id=$1', [userIdOf(req)]);
  if (!account.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  if (account.rows[0].plan !== 'pro' && account.rows[0].billing_mode !== 'demo') throw new HttpError(403, 'PDF downloads are included with the Pro plan. Switch to Demo mode to preview Pro features.');
  const result = await pool.query(`SELECT i.id,i.number,i.amount,i.currency,i.issued_at,i.due_at,i.status,c.name AS client_name
    FROM invoices i JOIN clients c ON c.user_id=i.user_id AND c.id=i.client_id AND c.dataset_mode=i.dataset_mode
    WHERE i.user_id=$1 AND i.id=$2 AND i.dataset_mode=$3`, [userIdOf(req),idParam(req.params.id),datasetModeOf(req)]);
  if (!result.rowCount) throw new HttpError(404, 'Invoice not found.');
  const invoice = result.rows[0];
  const safeName = invoice.number.replace(/[^a-zA-Z0-9_-]/g, '-');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="invoice-${safeName}.pdf"`);
  const pdf = new PDFDocument({ size: 'LETTER', margin: 54, info: { Title: `Invoice ${invoice.number}`, Author: 'FreelanceFlow' } });
  pdf.pipe(res);
  const left = 54, right = 558;
  pdf.fillColor('#526f53').font('Helvetica-Bold').fontSize(10).text('FREELANCEFLOW', left, 50);
  pdf.fillColor('#828880').font('Helvetica').fontSize(9).text('Independent work, in order', left, 67);
  pdf.fillColor('#2a2e29').font('Helvetica-Bold').fontSize(29).text('INVOICE', left, 122);
  pdf.fillColor('#676e65').font('Helvetica').fontSize(10).text(invoice.number, left, 157);
  pdf.fillColor('#526f53').font('Helvetica-Bold').fontSize(9).text(invoice.status.toUpperCase(), left, 157, { align: 'right', width: right-left });
  pdf.strokeColor('#e1e5df').moveTo(left, 181).lineTo(right, 181).stroke();
  pdf.fillColor('#8c9289').font('Helvetica-Bold').fontSize(8).text('BILL TO', left, 207);
  pdf.text('ISSUED', 345, 207);
  pdf.text('DUE DATE', 490, 207, { align: 'right', width: 68 });
  pdf.fillColor('#2a2e29').fontSize(11).text(invoice.client_name, left, 227);
  pdf.fillColor('#4b5149').font('Helvetica').fontSize(10).text(isoDate(invoice.issued_at), 345, 227);
  pdf.text(isoDate(invoice.due_at), 490, 227, { align: 'right', width: 68 });
  pdf.rect(left, 270, right-left, 32).fill('#f6f7f4');
  pdf.fillColor('#767c74').font('Helvetica-Bold').fontSize(8).text('DESCRIPTION', left+12, 283);
  pdf.text('AMOUNT', right-100, 283, { align: 'right', width: 88 });
  pdf.fillColor('#353a34').font('Helvetica').fontSize(10).text('Professional services', left+12, 323);
  pdf.text(`${invoice.currency} ${Number(invoice.amount).toFixed(2)}`, right-150, 323, { align: 'right', width: 138 });
  pdf.strokeColor('#e1e5df').moveTo(left, 349).lineTo(right, 349).stroke();
  pdf.fillColor('#676e65').fontSize(10).text('Subtotal', right-180, 375);
  pdf.text(`${invoice.currency} ${Number(invoice.amount).toFixed(2)}`, right-120, 375, { align: 'right', width: 120 });
  pdf.fillColor('#2a2e29').font('Helvetica-Bold').fontSize(12).text('Total due', right-180, 410);
  pdf.fillColor('#526f53').text(`${invoice.currency} ${Number(invoice.amount).toFixed(2)}`, right-120, 410, { align: 'right', width: 120 });
  pdf.strokeColor('#e1e5df').moveTo(left, 731).lineTo(right, 731).stroke();
  pdf.fillColor('#828880').font('Helvetica').fontSize(9).text('Thank you for your business.', left, 746);
  pdf.text('FreelanceFlow', right-100, 746, { align: 'right', width: 100 });
  pdf.end();
}));

app.get('/api/dashboard', auth, asyncRoute(async (req, res) => {
  const uid = userIdOf(req), mode = datasetModeOf(req);
  const [counts, invoices, hours, projects, tasks, recent] = await Promise.all([
    pool.query(`SELECT (SELECT count(*)::int FROM projects WHERE user_id=$1 AND dataset_mode=$2 AND status='In progress') AS active_projects,
      (SELECT count(*)::int FROM clients WHERE user_id=$1 AND dataset_mode=$2) AS client_count`, [uid,mode]),
    pool.query(`SELECT COALESCE(sum(amount) FILTER(WHERE status<>'Paid'),0)::numeric AS outstanding,
      count(*) FILTER(WHERE status<>'Paid')::int AS pending_count,
      count(*) FILTER(WHERE status<>'Paid' AND due_at<CURRENT_DATE)::int AS overdue_count,
      COALESCE(sum(amount) FILTER(WHERE status='Paid' AND issued_at>=date_trunc('month',CURRENT_DATE)),0)::numeric AS revenue_month
      FROM invoices WHERE user_id=$1 AND dataset_mode=$2`, [uid,mode]),
    pool.query(`SELECT COALESCE(sum(hours),0)::numeric AS hours_week FROM time_entries WHERE user_id=$1 AND dataset_mode=$2
      AND work_date>=date_trunc('week',CURRENT_DATE)::date`, [uid,mode]),
    pool.query(`${scopedProjectSelect} WHERE p.user_id=$1 AND p.dataset_mode=$2 AND p.status='In progress' GROUP BY p.id ORDER BY p.due_date NULLS LAST LIMIT 5`, [uid,mode]),
    pool.query('SELECT id,project_id,title,due_date,done FROM tasks WHERE user_id=$1 AND dataset_mode=$2 AND done=false ORDER BY due_date NULLS LAST LIMIT 5', [uid,mode]),
    pool.query(`SELECT id,number,client_id,amount,currency,issued_at,due_at,
      CASE WHEN status<>'Paid' AND due_at<CURRENT_DATE THEN 'Overdue' ELSE status END AS status,
      period_start,period_end FROM invoices WHERE user_id=$1 AND dataset_mode=$2 ORDER BY issued_at DESC LIMIT 3`, [uid,mode]),
  ]);
  const count = counts.rows[0], bill = invoices.rows[0];
  res.json({
    stats: { activeProjects: count.active_projects, clientCount: count.client_count, hoursWeek: Number(hours.rows[0].hours_week), outstanding: Number(bill.outstanding), pendingCount: bill.pending_count, overdueCount: bill.overdue_count, revenueMonth: Number(bill.revenue_month) },
    projects: projects.rows.map(projectDto), tasks: tasks.rows.map(taskDto), invoices: recent.rows.map(invoiceDto),
  });
}));
app.get('/api/reports', auth, asyncRoute(async (req, res) => {
  const uid = userIdOf(req), mode = datasetModeOf(req);
  const [summary, byMonth, budgets] = await Promise.all([
    pool.query(`SELECT COALESCE(sum(amount) FILTER(WHERE status='Paid' AND issued_at>=date_trunc('month',CURRENT_DATE)),0)::numeric AS revenue_month,
      COALESCE(sum(amount) FILTER(WHERE status<>'Paid'),0)::numeric AS outstanding,
      COALESCE((SELECT sum(hours) FROM time_entries WHERE user_id=$1 AND dataset_mode=$2 AND work_date>=date_trunc('month',CURRENT_DATE)::date),0)::numeric AS hours_month
      FROM invoices WHERE user_id=$1 AND dataset_mode=$2`, [uid,mode]),
    pool.query(`SELECT to_char(date_trunc('month',issued_at),'Mon') AS month,
      COALESCE(sum(amount) FILTER(WHERE status='Paid'),0)::numeric AS revenue
      FROM invoices WHERE user_id=$1 AND dataset_mode=$2 AND issued_at>=date_trunc('month',CURRENT_DATE)-interval '5 months'
      GROUP BY date_trunc('month',issued_at) ORDER BY date_trunc('month',issued_at)`, [uid,mode]),
    pool.query(`${scopedProjectSelect} WHERE p.user_id=$1 AND p.dataset_mode=$2 AND p.status='In progress' GROUP BY p.id ORDER BY p.due_date NULLS LAST`, [uid,mode]),
  ]);
  res.json({ summary: { revenueMonth: Number(summary.rows[0].revenue_month), outstanding: Number(summary.rows[0].outstanding), hoursMonth: Number(summary.rows[0].hours_month) }, months: byMonth.rows.map(r=>({ month:r.month, revenue:Number(r.revenue) })), budgets: budgets.rows.map(projectDto) });
}));

app.get('/api/reports/pdf', auth, asyncRoute(async (req, res) => {
  const uid = userIdOf(req), mode = datasetModeOf(req);
  const account = await pool.query('SELECT plan,billing_mode FROM users WHERE id=$1', [uid]);
  if (!account.rowCount) throw new HttpError(401, 'Your account is no longer available.');
  if (account.rows[0].plan !== 'pro' && account.rows[0].billing_mode !== 'demo') {
    throw new HttpError(403, 'PDF report downloads are included with Pro. Switch to Demo to preview this feature.');
  }
  const [summary, months, projects] = await Promise.all([
    pool.query(`SELECT COALESCE(sum(amount) FILTER(WHERE status='Paid' AND issued_at>=date_trunc('month',CURRENT_DATE)),0)::numeric AS revenue_month,
      COALESCE(sum(amount) FILTER(WHERE status<>'Paid'),0)::numeric AS outstanding,
      COALESCE((SELECT sum(hours) FROM time_entries WHERE user_id=$1 AND dataset_mode=$2 AND work_date>=date_trunc('month',CURRENT_DATE)::date),0)::numeric AS hours_month
      FROM invoices WHERE user_id=$1 AND dataset_mode=$2`, [uid,mode]),
    pool.query(`SELECT to_char(date_trunc('month',issued_at),'Mon YYYY') AS month,
      COALESCE(sum(amount) FILTER(WHERE status='Paid'),0)::numeric AS revenue
      FROM invoices WHERE user_id=$1 AND dataset_mode=$2 AND issued_at>=date_trunc('month',CURRENT_DATE)-interval '5 months'
      GROUP BY date_trunc('month',issued_at) ORDER BY date_trunc('month',issued_at)`, [uid,mode]),
    pool.query(`SELECT p.name,c.name AS client_name,p.budget,c.hourly_rate,
      COALESCE(sum(t.hours),0)::numeric AS hours
      FROM projects p JOIN clients c ON c.user_id=p.user_id AND c.id=p.client_id AND c.dataset_mode=p.dataset_mode
      LEFT JOIN time_entries t ON t.project_id=p.id AND t.user_id=p.user_id AND t.dataset_mode=p.dataset_mode
      WHERE p.user_id=$1 AND p.dataset_mode=$2 AND p.status='In progress' GROUP BY p.id,c.name,c.hourly_rate ORDER BY p.due_date NULLS LAST`, [uid,mode]),
  ]);
  const metrics = summary.rows[0];
  const currency = 'USD';
  const formatMoney = value => new Intl.NumberFormat('en-US', { style:'currency', currency, maximumFractionDigits:0 }).format(Number(value)||0);
  const safeDate = new Date().toLocaleDateString('en-IN', { year:'numeric', month:'long', day:'numeric' });
  res.setHeader('Content-Type','application/pdf');
  res.setHeader('Content-Disposition',`attachment; filename="freelanceflow-report-${new Date().toISOString().slice(0,10)}.pdf"`);
  const pdf = new PDFDocument({ size:'A4', margin:48, info:{ Title:'FreelanceFlow Workspace Report', Author:'FreelanceFlow' } });
  pdf.pipe(res);
  const left=48, right=547, width=right-left;
  pdf.fillColor('#526c4f').font('Helvetica-Bold').fontSize(9).text('FREELANCEFLOW  /  BUSINESS REPORT',left,44);
  pdf.fillColor('#252a24').font('Helvetica-Bold').fontSize(25).text('Workspace performance',left,72);
  pdf.fillColor('#767d73').font('Helvetica').fontSize(9).text(`Prepared ${safeDate}`,left,108);
  pdf.strokeColor('#dfe4dc').moveTo(left,130).lineTo(right,130).stroke();
  const cards=[['Revenue this month',formatMoney(metrics.revenue_month)],['Outstanding',formatMoney(metrics.outstanding)],['Billable hours',`${Number(metrics.hours_month).toFixed(1)} h`]];
  const gap=10, cardW=(width-gap*2)/3, cardY=149;
  cards.forEach(([label,value],index)=>{
    const x=left+index*(cardW+gap);
    pdf.roundedRect(x,cardY,cardW,62,5).fillAndStroke('#f7f8f5','#e4e8e1');
    pdf.fillColor('#777e74').font('Helvetica').fontSize(8).text(label.toUpperCase(),x+11,cardY+12,{width:cardW-22});
    pdf.fillColor('#2b332a').font('Helvetica-Bold').fontSize(15).text(value,x+11,cardY+32,{width:cardW-22});
  });
  let y=238;
  const sectionTitle=(title)=>{pdf.fillColor('#30382f').font('Helvetica-Bold').fontSize(13).text(title,left,y); y+=24;};
  sectionTitle('Revenue over time');
  const monthRows=months.rows;
  if (!monthRows.length) { pdf.fillColor('#777e74').font('Helvetica').fontSize(9).text('No invoice revenue recorded for this period.',left,y); y+=18; }
  monthRows.forEach(row=>{
    if (y>735) { pdf.addPage(); y=48; }
    const amount=Number(row.revenue)||0;
    pdf.fillColor('#4b5149').font('Helvetica').fontSize(9).text(row.month,left,y,{width:110});
    pdf.fillColor('#4b5149').text(formatMoney(amount),left+120,y,{width:90,align:'right'});
    pdf.roundedRect(left+225,y+2,width-225,9,4).fill('#edf0eb');
    if (amount>0) pdf.roundedRect(left+225,y+2,Math.max(3,(width-225)*(amount/Math.max(...monthRows.map(item=>Number(item.revenue)||0),1))),9,4).fill('#789072');
    y+=19;
  });
  y+=15;
  if (y>680) { pdf.addPage(); y=48; }
  sectionTitle('Project budget health');
  pdf.fillColor('#7a8178').font('Helvetica-Bold').fontSize(7.5).text('PROJECT',left,y,{width:160});
  pdf.text('CLIENT',left+166,y,{width:115});
  pdf.text('BUDGET',left+290,y,{width:75,align:'right'});
  pdf.text('SPENT',left+375,y,{width:75,align:'right'});
  pdf.text('USED',left+455,y,{width:44,align:'right'});
  y+=15; pdf.strokeColor('#e4e8e1').moveTo(left,y).lineTo(right,y).stroke(); y+=9;
  if (!projects.rows.length) { pdf.fillColor('#777e74').font('Helvetica').fontSize(9).text('No active projects.',left,y); y+=18; }
  projects.rows.forEach(project=>{
    if (y>755) { pdf.addPage(); y=48; }
    const budget=Number(project.budget)||0, spent=Number(project.hours)*Number(project.hourly_rate), percent=budget?Math.round(spent/budget*100):0;
    pdf.fillColor('#343a33').font('Helvetica').fontSize(8).text(project.name,left,y,{width:160,ellipsis:true});
    pdf.fillColor('#626960').text(project.client_name,left+166,y,{width:115,ellipsis:true});
    pdf.text(formatMoney(budget),left+290,y,{width:75,align:'right'});
    pdf.text(formatMoney(spent),left+375,y,{width:75,align:'right'});
    pdf.text(`${percent}%`,left+455,y,{width:44,align:'right'});
    y+=20;
  });
  pdf.strokeColor('#dfe4dc').moveTo(left,770).lineTo(right,770).stroke();
  pdf.fillColor('#8a9087').font('Helvetica').fontSize(8).text('FreelanceFlow · Workspace report · Generated from saved account data',left,780,{width});
  pdf.end();
}));

app.post('/api/sample-data', auth, asyncRoute(async (req, res) => {
  const uid = userIdOf(req), mode = datasetModeOf(req);
  if (mode !== 'demo') throw new HttpError(409, 'Sample records are loaded into the isolated Demo workspace. Switch to Demo mode first.');
  const result = await transaction(async client => {
    const existing = await client.query("SELECT count(*)::int AS n FROM clients WHERE user_id=$1 AND dataset_mode='demo'", [uid]);
    if (existing.rows[0].n) throw new HttpError(409, 'Sample data can be loaded only into an empty workspace.');
    const [north, field] = (await client.query(`INSERT INTO clients(user_id,dataset_mode,name,contact,email,hourly_rate,color) VALUES
      ($1,$2,'Northstar Studio','Maya Chen','maya@northstar.example',120,'#aab7a0'),
      ($1,$2,'Fieldwork Coffee','Jon Bell','jon@fieldwork.example',95,'#d5a982') RETURNING id,name`, [uid,mode])).rows;
    const [brand, store] = (await client.query(`INSERT INTO projects(user_id,dataset_mode,client_id,name,status,budget,due_date,color) VALUES
      ($1,$2,$3,'Brand & digital refresh','In progress',12000,CURRENT_DATE+8,'#aab7a0'),
      ($1,$2,$4,'E-commerce storefront','In progress',8500,CURRENT_DATE+3,'#d5a982'),
      ($1,$2,$3,'Campaign landing page','Completed',4200,CURRENT_DATE-12,'#aab7a0') RETURNING id,name`, [uid,mode,north.id,field.id])).rows;
    await client.query(`INSERT INTO tasks(user_id,dataset_mode,project_id,title,due_date,done) VALUES
      ($1,$2,$3,'Present identity concepts',CURRENT_DATE+4,false),($1,$2,$4,'Send product photography',CURRENT_DATE+2,false),($1,$2,$3,'Explore type directions',CURRENT_DATE-1,true)`, [uid,mode,brand.id,store.id]);
    const issued = new Date();
    const due1 = new Date(issued); due1.setDate(due1.getDate()+14);
    const due2 = new Date(issued); due2.setDate(due2.getDate()-5);
    const [paid, open, overdue] = (await client.query(`INSERT INTO invoices(user_id,dataset_mode,client_id,number,amount,issued_at,due_at,status) VALUES
      ($1,$2,$3,'FF-${issued.getUTCFullYear()}-0001',5280,CURRENT_DATE-32,CURRENT_DATE-18,'Paid'),
      ($1,$2,$3,'FF-${issued.getUTCFullYear()}-0002',3840,CURRENT_DATE-4,$4,'Awaiting payment'),
      ($1,$2,$5,'FF-${issued.getUTCFullYear()}-0003',2470,CURRENT_DATE-20,$6,'Awaiting payment') RETURNING id,number`, [uid,mode,north.id,due1.toISOString().slice(0,10),field.id,due2.toISOString().slice(0,10)])).rows;
    const entries = await client.query(`INSERT INTO time_entries(user_id,dataset_mode,project_id,note,work_date,hours,hourly_rate,invoice_id) VALUES
      ($1,$2,$3,'Identity exploration',CURRENT_DATE-32,20,120,$4),($1,$2,$3,'Visual direction',CURRENT_DATE-31,24,120,$4),
      ($1,$2,$3,'Campaign design',CURRENT_DATE-3,20,120,$5),($1,$2,$3,'Landing page build',CURRENT_DATE-2,12,120,$5),
      ($1,$2,$6,'Storefront design',CURRENT_DATE-20,20,95,$7),($1,$2,$6,'Responsive implementation',CURRENT_DATE-19,6,95,$7),
      ($1,$2,$3,'Current identity notes',CURRENT_DATE,3.25,120,NULL),($1,$2,$6,'Current responsive states',CURRENT_DATE,1.75,95,NULL) RETURNING id`, [uid,mode,brand.id,paid.id,open.id,store.id,overdue.id]);
    await client.query('UPDATE users SET invoice_sequence=GREATEST(invoice_sequence,4) WHERE id=$1', [uid]);
    return { sample: true, clients: 2, projects: 3, tasks: 3, entries: entries.rowCount };
  });
  res.status(201).json(result);
}));

const frontendDir = fileURLToPath(new URL('../dist/', import.meta.url));
const frontendIndex = fileURLToPath(new URL('../dist/index.html', import.meta.url));
if (existsSync(frontendIndex)) {
  app.use(express.static(frontendDir));
  app.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api/')) {
      return res.sendFile(frontendIndex, error => { if (error) next(error); });
    }
    next();
  });
}

app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues.map(issue=>issue.message).join(' ') });
  if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
  if (error.code === '23505') return res.status(409).json({ error: 'That record already exists.' });
  if (error.code === '23503') return res.status(409).json({ error: 'This record is still linked to other data.' });
  console.error(error);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

await initializeDatabase();
app.listen(port, '0.0.0.0', () => console.log(`FreelanceFlow API listening on port ${port}`));
