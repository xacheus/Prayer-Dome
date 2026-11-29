'use strict';

/*
 * Server-side registration email verification service (Vercel + Node).
 * ====================================================================
 * Mirrors sendRegistrationVerificationCode and verifyRegistrationCode in
 * functions/index.js so email verification works on Vercel deployments
 * (/api/email-verify -> /api/system?op=email-verify) without requiring
 * Firebase Cloud Functions / Blaze billing, while keeping Cloud Functions
 * parity for Firebase Hosting deployments.
 */

const crypto = require('crypto');
const brevoDefault = require('../functions/brevo');

const REG_CODE_TTL_MS = 10 * 60 * 1000;
const REG_CODE_RESEND_MS = 60 * 1000;
const REG_CODE_MAX_ATTEMPTS = 5;
const REG_CODE_MAX_SENDS = 5;

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function cleanEnvValue(value) {
  return String(value == null ? '' : value).trim();
}

let cachedAdmin = null;
function defaultFirebaseAdmin() {
  if (cachedAdmin) return cachedAdmin;
  let admin;
  try {
    admin = require('firebase-admin');
  } catch (error) {
    throw new HttpError(503, 'unavailable', 'Server dependencies are not installed.');
  }
  if (!admin.apps.length) {
    const json = cleanEnvValue(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT);
    if (json) {
      let credential;
      try {
        credential = JSON.parse(json);
      } catch (e) {
        throw new HttpError(503, 'failed-precondition', 'Invalid Firebase service account configuration.');
      }
      admin.initializeApp({ credential: admin.credential.cert(credential) });
    } else if (cleanEnvValue(process.env.GOOGLE_APPLICATION_CREDENTIALS) ||
      cleanEnvValue(process.env.FIREBASE_PROJECT_ID) || cleanEnvValue(process.env.GCLOUD_PROJECT)) {
      admin.initializeApp();
    } else {
      throw new HttpError(503, 'failed-precondition',
        'FIREBASE_SERVICE_ACCOUNT_JSON is not configured on this deployment.');
    }
  }
  try { admin.firestore().settings({ ignoreUndefinedProperties: true }); } catch (e) {}
  cachedAdmin = admin;
  return admin;
}

function registrationCodeHash(code, salt) {
  return crypto.scryptSync(String(code), String(salt), 32).toString('hex');
}

function millisFrom(value) {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.toDate === 'function') return value.toDate().getTime();
  if (value.seconds != null) return value.seconds * 1000;
  if (value._seconds != null) return value._seconds * 1000;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function registrationDeliveryMessage(error) {
  const code = error && error.code ? String(error.code) : '';
  if (code === 'not_configured') {
    return 'Verification email could not be sent because the mail service is not configured yet. Please contact info@prayerdome.net.';
  }
  if (code === 'invalid_email') {
    return 'Enter a valid email address before requesting a verification code.';
  }
  if (code === 'sender_not_verified') {
    return 'The Prayer Dome sender address is still being verified. Please try again shortly or contact info@prayerdome.net.';
  }
  if (code === 'brevo_http_401' || code === 'brevo_http_403') {
    return 'The mail service rejected the configured credentials. Please contact info@prayerdome.net.';
  }
  if (code === 'brevo_http_429') {
    return 'Too many emails were sent just now. Please wait a minute and try again.';
  }
  return 'We could not deliver the verification email right now. Please try again or contact info@prayerdome.net.';
}

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function createAccountEmailService(deps) {
  const getAdmin = (deps && deps.getAdmin) || defaultFirebaseAdmin;
  const brevo = (deps && deps.brevo) || brevoDefault;
  const env = (deps && deps.env) || process.env;
  const registrationCodeSends = new Map();

  function timestampFromMillis(admin, ms) {
    if (admin.firestore && admin.firestore.Timestamp && typeof admin.firestore.Timestamp.fromMillis === 'function') {
      return admin.firestore.Timestamp.fromMillis(ms);
    }
    return new Date(ms);
  }

  function serverTimestamp(admin) {
    if (admin.firestore && admin.firestore.FieldValue && typeof admin.firestore.FieldValue.serverTimestamp === 'function') {
      return admin.firestore.FieldValue.serverTimestamp();
    }
    return new Date();
  }

  function deleteField(admin) {
    if (admin.firestore && admin.firestore.FieldValue && typeof admin.firestore.FieldValue.delete === 'function') {
      return admin.firestore.FieldValue.delete();
    }
    return null;
  }

  async function sendRegistrationVerificationCode(uid, decoded, data) {
    const email = brevo.cleanEmail(decoded && decoded.email);
    if (!email) {
      throw new HttpError(400, 'failed-precondition', 'Add a valid email address to your account first.');
    }
    if (decoded && decoded.email_verified === true) {
      return { sent: false, reason: 'already-verified' };
    }

    const now = Date.now();
    const recentAttempt = registrationCodeSends.get(uid) || 0;
    if (now - recentAttempt < 10000) {
      throw new HttpError(429, 'resource-exhausted',
        'A verification code was just requested. Please wait a moment.',
        { retryAfterSeconds: Math.ceil((10000 - (now - recentAttempt)) / 1000) });
    }
    registrationCodeSends.set(uid, now);

    const admin = getAdmin();
    const db = admin.firestore();
    const ref = db.collection('registrationVerification').doc(uid);

    let previous = null;
    try {
      const snap = await ref.get();
      if (snap.exists) previous = snap.data() || null;
    } catch (error) {
      registrationCodeSends.delete(uid);
      throw new HttpError(503, 'unavailable', 'Could not check previous verification requests. Please try again.');
    }

    const lastSentAt = millisFrom(previous && previous.lastSentAt);
    if (lastSentAt && now - lastSentAt < REG_CODE_RESEND_MS) {
      const wait = Math.ceil((REG_CODE_RESEND_MS - (now - lastSentAt)) / 1000);
      registrationCodeSends.delete(uid);
      throw new HttpError(429, 'resource-exhausted',
        'Please wait ' + wait + ' seconds before requesting a new code.',
        { retryAfterSeconds: wait });
    }

    const windowStart = millisFrom(previous && previous.windowStartedAt);
    const sameWindow = Boolean(windowStart && now - windowStart < 60 * 60 * 1000);
    const sends = sameWindow ? (Number(previous && previous.sends) || 0) : 0;
    if (sameWindow && sends >= REG_CODE_MAX_SENDS) {
      registrationCodeSends.delete(uid);
      throw new HttpError(429, 'resource-exhausted',
        'Too many verification emails. Please try again in an hour.',
        { retryAfterSeconds: 3600 });
    }

    let name = String((data && data.name) || (decoded && decoded.name) || '').slice(0, 80);
    try {
      const profile = await db.collection('users').doc(uid).get();
      if (profile.exists && profile.data() && profile.data().fullName) {
        name = String(profile.data().fullName).slice(0, 80);
      }
    } catch (error) { /* optional */ }

    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const sendRecord = {
      uid,
      email,
      codeHash: registrationCodeHash(code, salt),
      hashAlgo: 'scrypt',
      salt,
      attempts: 0,
      sends: sends + 1,
      windowStartedAt: sameWindow && previous && previous.windowStartedAt
        ? previous.windowStartedAt
        : timestampFromMillis(admin, now),
      lastSentAt: timestampFromMillis(admin, now),
      expiresAt: timestampFromMillis(admin, now + REG_CODE_TTL_MS),
      consumed: false,
      deliveryStatus: 'sending',
      updatedAt: serverTimestamp(admin)
    };

    try {
      await ref.set(sendRecord, { merge: true });
    } catch (error) {
      registrationCodeSends.delete(uid);
      throw new HttpError(500, 'internal', 'The verification code could not be prepared. Please try again.');
    }

    const logRef = db.collection('emailOutbox').doc('verification_' + uid + '_' + now.toString(36));
    try {
      await logRef.set({
        event: 'email_verification',
        category: 'account',
        essential: true,
        userId: uid,
        recipient: email,
        recipientName: name,
        subject: 'Your Prayer Dome verification code',
        status: 'sending',
        attempts: 1,
        retryable: false,
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin)
      });
    } catch (error) { /* logging is best-effort */ }

    let delivery;
    try {
      delivery = await brevo.sendRegistrationCodeEmail({
        email,
        name,
        code,
        minutes: REG_CODE_TTL_MS / 60000,
        env
      });
    } catch (error) {
      registrationCodeSends.delete(uid);
      await ref.delete().catch(() => {});
      const message = registrationDeliveryMessage(error);
      await logRef.set({
        status: 'failed',
        lastError: message,
        failureReason: message,
        updatedAt: serverTimestamp(admin)
      }, { merge: true }).catch(() => {});
      const status = error && (error.code === 'not_configured' || error.code === 'sender_not_verified') ? 503
        : error && error.code === 'invalid_email' ? 400
          : error && error.code === 'brevo_http_429' ? 429
            : 502;
      throw new HttpError(status, 'unavailable', message);
    }

    await ref.set({
      deliveryStatus: 'sent',
      messageId: delivery && delivery.messageId ? String(delivery.messageId) : null,
      updatedAt: serverTimestamp(admin)
    }, { merge: true }).catch(() => {});

    await logRef.set({
      status: 'sent',
      provider: 'brevo',
      messageId: delivery && delivery.messageId ? String(delivery.messageId) : null,
      sentAt: serverTimestamp(admin),
      updatedAt: serverTimestamp(admin)
    }, { merge: true }).catch(() => {});

    return {
      sent: true,
      resendAfterSeconds: Math.round(REG_CODE_RESEND_MS / 1000),
      expiresInSeconds: Math.round(REG_CODE_TTL_MS / 1000)
    };
  }

  async function sendWelcomeEmailBestEffort(admin, db, uid, email, name) {
    try {
      if (!email || typeof brevo.isConfigured !== 'function' || !brevo.isConfigured(env)) return;
      const outboxRef = db.collection('emailOutbox').doc('evt_welcome_' + uid);
      const existing = await outboxRef.get();
      if (existing.exists && existing.data() && existing.data().status === 'sent') return;
      const display = String(name || '').trim() || 'Beloved Member';
      const siteUrl = cleanEnvValue(env.PD_SITE_URL || 'https://prayerdome.net').replace(/\/+$/, '');
      const subject = 'Welcome to Prayer Dome';
      const htmlContent = '<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0f172a;">'
        + '<h2 style="margin:0 0 12px;color:#0a4d9b;">Welcome to Prayer Dome</h2>'
        + '<p>Grace and peace, ' + escapeHtml(display) + '.</p>'
        + '<p>Your Prayer Dome email address is now verified and your account is ready.</p>'
        + '<p style="margin:20px 0;"><a href="' + escapeHtml(siteUrl + '/account.html') + '" '
        + 'style="display:inline-block;background:#0a4d9b;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;">Open My Account</a></p>'
        + '<p style="font-size:13px;color:#475569;">Prayer Dome Ministry &middot; Lusaka</p></div>';
      const textContent = 'Welcome to Prayer Dome, ' + display + '.\n\n'
        + 'Your Prayer Dome email address is verified and your account is ready.\n'
        + 'Open your account: ' + siteUrl + '/account.html\n';
      const sent = await brevo.sendTransactionalEmail({
        email,
        name: display,
        subject,
        htmlContent,
        textContent,
        tags: ['welcome', 'account'],
        env
      });
      await outboxRef.set({
        event: 'welcome',
        category: 'account',
        essential: false,
        userId: uid,
        recipient: email,
        recipientName: display,
        subject,
        status: 'sent',
        provider: 'brevo',
        messageId: sent && sent.messageId ? String(sent.messageId) : null,
        sentAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin)
      }, { merge: true }).catch(() => {});
    } catch (error) {
      /* Welcome mail must never undo verification */
    }
  }

  async function verifyRegistrationCode(uid, decoded, data) {
    const code = String((data && data.code) || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) {
      throw new HttpError(400, 'invalid-argument', 'Enter the six-digit code from your email.');
    }

    const email = brevo.cleanEmail(decoded && decoded.email);
    const admin = getAdmin();
    const db = admin.firestore();
    const ref = db.collection('registrationVerification').doc(uid);

    const outcome = await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      if (!snap.exists) {
        throw new HttpError(404, 'not-found', 'Request a verification code first.');
      }
      const record = snap.data() || {};
      if (record.consumed) {
        throw new HttpError(409, 'failed-precondition', 'This code has already been used. Request a new code.');
      }
      if (record.email !== email) {
        throw new HttpError(409, 'failed-precondition', 'Your email address changed. Request a new code.');
      }
      const expiresAt = millisFrom(record.expiresAt);
      if (!expiresAt || Date.now() > expiresAt) {
        throw new HttpError(410, 'deadline-exceeded', 'This verification code has expired. Request a new one.');
      }
      const attempts = Number(record.attempts) || 0;
      if (attempts >= REG_CODE_MAX_ATTEMPTS) {
        throw new HttpError(429, 'resource-exhausted', 'Too many incorrect attempts. Request a new code.');
      }
      const expected = Buffer.from(String(record.codeHash || ''), 'hex');
      const actual = Buffer.from(registrationCodeHash(code, record.salt || ''), 'hex');
      if (!expected.length || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        const remaining = Math.max(0, REG_CODE_MAX_ATTEMPTS - attempts - 1);
        transaction.set(ref, {
          attempts: attempts + 1,
          updatedAt: serverTimestamp(admin)
        }, { merge: true });
        return { ok: false, remaining };
      }

      transaction.set(ref, {
        consumed: true,
        consumedAt: serverTimestamp(admin),
        attempts: attempts + 1
      }, { merge: true });
      return { ok: true };
    });

    if (!outcome.ok) {
      throw new HttpError(400, 'invalid-argument',
        outcome.remaining
          ? 'That code is incorrect. ' + outcome.remaining + ' attempt' + (outcome.remaining === 1 ? '' : 's') + ' left.'
          : 'Too many incorrect attempts. Request a new code.');
    }

    try {
      await admin.auth().updateUser(uid, { emailVerified: true });
    } catch (error) {
      await ref.set({ consumed: false }, { merge: true }).catch(() => {});
      throw new HttpError(500, 'internal', 'The account could not be verified. Please try again.');
    }

    await db.collection('users').doc(uid).set({
      emailVerified: true,
      emailVerifiedAt: serverTimestamp(admin),
      registrationPending: false,
      registrationComplete: true,
      registrationCompletedAt: serverTimestamp(admin),
      updatedAt: serverTimestamp(admin)
    }, { merge: true });

    const del = deleteField(admin);
    const cleanup = {
      consumed: true,
      completedAt: serverTimestamp(admin)
    };
    if (del !== null) {
      cleanup.codeHash = del;
      cleanup.salt = del;
    }
    await ref.set(cleanup, { merge: true }).catch(() => {});

    await sendWelcomeEmailBestEffort(admin, db, uid, email, decoded && decoded.name);
    return { verified: true };
  }

  function sendJson(res, status, payload, extraHeaders) {
    const body = JSON.stringify(payload);
    const headers = Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, extraHeaders || {});
    if (typeof res.status === 'function' && typeof res.json === 'function') {
      Object.entries(headers).forEach(([k, v]) => {
        if (typeof res.setHeader === 'function') res.setHeader(k, v);
      });
      return res.status(status).json(payload);
    }
    res.writeHead(status, Object.assign({ 'Content-Length': Buffer.byteLength(body) }, headers));
    res.end(body);
  }

  async function readJsonBody(req) {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') {
      try { return JSON.parse(req.body); } catch (e) { return null; }
    }
    return new Promise((resolve) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 65536) req.destroy();
      });
      req.on('end', () => {
        if (!raw) return resolve({});
        try { resolve(JSON.parse(raw)); } catch (e) { resolve(null); }
      });
      req.on('error', () => resolve(null));
    });
  }

  function bearerToken(req) {
    const header = (req.headers && (req.headers.authorization || req.headers.Authorization)) || '';
    const match = String(header).match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
  }

  async function emailVerifyHandler(req, res) {
    const method = String((req && req.method) || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      return sendJson(res, 204, {}, { Allow: 'POST, OPTIONS' });
    }
    if (method !== 'POST') {
      return sendJson(res, 405, {
        ok: false,
        error: { code: 'method-not-allowed', message: 'Use POST for email verification.' }
      }, { Allow: 'POST, OPTIONS' });
    }

    const token = bearerToken(req);
    if (!token) {
      return sendJson(res, 401, {
        ok: false,
        error: { code: 'unauthenticated', message: 'Sign in before requesting or checking a verification code.' }
      });
    }

    let decoded;
    try {
      const admin = getAdmin();
      decoded = await admin.auth().verifyIdToken(token, true);
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(res, error.status, {
          ok: false,
          error: { code: error.code, message: error.message }
        });
      }
      return sendJson(res, 401, {
        ok: false,
        error: { code: 'unauthenticated', message: 'Your session expired. Please sign in again.' }
      });
    }

    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') {
      return sendJson(res, 400, {
        ok: false,
        error: { code: 'invalid-argument', message: 'Send JSON request data.' }
      });
    }

    const action = String(body.action || '').trim().toLowerCase();
    try {
      if (action === 'send') {
        const result = await sendRegistrationVerificationCode(decoded.uid, decoded, body);
        return sendJson(res, 200, Object.assign({ ok: true }, result));
      }
      if (action === 'verify') {
        const result = await verifyRegistrationCode(decoded.uid, decoded, body);
        return sendJson(res, 200, Object.assign({ ok: true }, result));
      }
      return sendJson(res, 400, {
        ok: false,
        error: { code: 'invalid-argument', message: 'Unsupported email verification action.' }
      });
    } catch (error) {
      if (error instanceof HttpError) {
        const errPayload = { code: error.code, message: error.message };
        if (error.details !== undefined) errPayload.details = error.details;
        return sendJson(res, error.status, { ok: false, error: errPayload });
      }
      console.error('Email verification error:', error && error.message);
      return sendJson(res, 500, {
        ok: false,
        error: { code: 'internal', message: 'Email verification could not be completed. Please try again.' }
      });
    }
  }

  return {
    sendRegistrationVerificationCode,
    verifyRegistrationCode,
    emailVerifyHandler,
    HttpError
  };
}

const defaultService = createAccountEmailService();

module.exports = Object.assign({
  createAccountEmailService,
  registrationCodeHash,
  registrationDeliveryMessage
}, defaultService);
