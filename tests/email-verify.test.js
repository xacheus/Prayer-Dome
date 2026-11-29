'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createAccountEmailService } = require('../lib/account-email-server');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function memoryHarness(options = {}) {
  const docs = new Map(Object.entries(options.docs || {}));
  const authUsers = new Map(Object.entries(options.authUsers || {
    u1: { uid: 'u1', email: 'member@prayerdome.net', emailVerified: false }
  }));
  const sentEmails = [];

  const docRef = (col, id) => ({
    _key: col + '/' + id,
    get: async () => {
      const data = docs.get(col + '/' + id);
      return { exists: data !== undefined, data: () => (data ? Object.assign({}, data) : undefined) };
    },
    set: async (data, opts) => {
      const key = col + '/' + id;
      const base = (opts && opts.merge && docs.get(key)) ? Object.assign({}, docs.get(key)) : {};
      const next = Object.assign(base, data);
      for (const [k, v] of Object.entries(next)) {
        if (v && v.__deleteField) delete next[k];
      }
      docs.set(key, next);
    },
    delete: async () => {
      docs.delete(col + '/' + id);
    }
  });

  const admin = {
    firestore: Object.assign(
      () => ({
        collection: (col) => ({ doc: (id) => docRef(col, id) }),
        runTransaction: async (fn) => fn({
          get: (ref) => ref.get(),
          set: (ref, data, opts) => ref.set(data, opts)
        })
      }),
      {
        Timestamp: { fromMillis: (ms) => ({ toMillis: () => ms }) },
        FieldValue: {
          serverTimestamp: () => new Date(),
          delete: () => ({ __deleteField: true })
        }
      }
    ),
    auth: () => ({
      verifyIdToken: async (token) => {
        if (token !== 'valid-token') throw new Error('invalid token');
        return options.decoded || { uid: 'u1', email: 'member@prayerdome.net', email_verified: false, name: 'Grace Member' };
      },
      updateUser: async (uid, updates) => {
        const current = authUsers.get(uid) || { uid };
        authUsers.set(uid, Object.assign({}, current, updates));
      }
    })
  };

  const brevo = {
    cleanEmail: (e) => String(e || '').trim().toLowerCase(),
    isConfigured: () => !options.brevoUnconfigured,
    sendRegistrationCodeEmail: async (payload) => {
      if (options.brevoUnconfigured) {
        const err = new Error('BREVO_API_KEY missing');
        err.code = 'not_configured';
        throw err;
      }
      sentEmails.push(payload);
      return { messageId: 'msg-123' };
    },
    sendTransactionalEmail: async (payload) => {
      sentEmails.push(Object.assign({ welcome: true }, payload));
      return { messageId: 'welcome-123' };
    }
  };

  const service = createAccountEmailService({
    getAdmin: () => admin,
    brevo,
    env: { PD_SITE_URL: 'https://prayerdome.net' }
  });

  const invoke = async (method, headers, body) => {
    const res = { statusCode: 200, headers: {}, body: '' };
    res.setHeader = (k, v) => { res.headers[k] = v; };
    res.status = (s) => { res.statusCode = s; return res; };
    res.json = (p) => { res.body = p; return res; };
    res.writeHead = (s, h) => { res.statusCode = s; Object.assign(res.headers, h); };
    res.end = (b) => { res.body = b ? JSON.parse(b) : {}; };
    await service.emailVerifyHandler({ method, headers, body }, res);
    return res;
  };

  return { docs, authUsers, sentEmails, invoke };
}

test('Vercel /api/email-verify sends a 6-digit code, rejects bad codes, and verifies cleanly', async () => {
  const { docs, authUsers, sentEmails, invoke } = memoryHarness();

  const sendRes = await invoke('POST', { authorization: 'Bearer valid-token' }, { action: 'send', name: 'Grace Member' });
  assert.equal(sendRes.statusCode, 200);
  assert.equal(sendRes.body.ok, true);
  assert.equal(sendRes.body.sent, true);
  assert.equal(sentEmails.length, 1);
  assert.match(sentEmails[0].code, /^\d{6}$/);

  const saved = docs.get('registrationVerification/u1');
  assert.ok(saved.codeHash && saved.salt);
  assert.notEqual(saved.codeHash, sentEmails[0].code, 'plaintext code must never be stored');

  const wrongRes = await invoke('POST', { authorization: 'Bearer valid-token' }, { action: 'verify', code: '000000' });
  if (sentEmails[0].code !== '000000') {
    assert.equal(wrongRes.statusCode, 400);
    assert.match(wrongRes.body.error.message, /incorrect/i);
  }

  const verifyRes = await invoke('POST', { authorization: 'Bearer valid-token' }, { action: 'verify', code: sentEmails[0].code });
  assert.equal(verifyRes.statusCode, 200);
  assert.equal(verifyRes.body.ok, true);
  assert.equal(verifyRes.body.verified, true);
  assert.equal(authUsers.get('u1').emailVerified, true);
  assert.equal(docs.get('users/u1').emailVerified, true);
  assert.equal(docs.get('users/u1').registrationComplete, true);
  assert.equal(docs.get('registrationVerification/u1').codeHash, undefined);
});

test('Vercel /api/email-verify returns clear 503 guidance when Brevo is unconfigured instead of internal', async () => {
  const { docs, invoke } = memoryHarness({ brevoUnconfigured: true });
  const res = await invoke('POST', { authorization: 'Bearer valid-token' }, { action: 'send' });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.ok, false);
  assert.match(res.body.error.message, /not configured|info@prayerdome\.net/i);
  assert.equal(docs.get('registrationVerification/u1'), undefined, 'failed delivery cleans up pending record');
});

test('account.html, api/system.js, and vercel.json wire /api/email-verify with fallback', () => {
  const vercel = JSON.parse(read('vercel.json'));
  assert.ok(vercel.rewrites.some((r) => r.source === '/api/email-verify' && r.destination === '/api/system?op=email-verify'));
  const system = read('api/system.js');
  assert.match(system, /accountEmailServer\.emailVerifyHandler/);
  const account = read('account.html');
  assert.match(account, /\/api\/email-verify/);
  assert.match(account, /sendRegistrationCodeWithFallback/);
  assert.match(account, /verifyRegistrationCodeWithFallback/);
  assert.match(account, /formatVerifyErrorMessage/);
});

test('Firebase Storage is completely removed in favor of Cloudinary', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'storage.rules')), false, 'storage.rules must be deleted');
  const firebase = JSON.parse(read('firebase.json'));
  assert.equal(firebase.storage, undefined, 'firebase.json must not configure Firebase Storage');
  for (const file of ['admin.html', 'chat.html', 'event.html', 'events.html', 'give.html', 'support.html',
    'assets/pd-radio-admin.js', 'functions/billing.js', 'lib/billing-server.js']) {
    const src = read(file);
    assert.doesNotMatch(src, /firebase-storage\.js|getStorage\(|uploadBytes|getDownloadURL|admin\.storage\(/,
      `${file} must not reference Firebase Storage`);
  }
  for (const page of ['event.html', 'events.html', 'give.html', 'support.html', 'chat.html', 'admin.html']) {
    assert.match(read(page), /pd-upload\.js/, `${page} must load Cloudinary uploader pd-upload.js`);
  }
});
