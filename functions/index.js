// Use the v1 compatibility surface because these exports intentionally use
// first-generation triggers (pubsub.schedule, firestore.document and onCall).
// firebase-functions v7 no longer exposes that surface from the package root.
const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const shareHandler = require('./share');
const brevo = require('./brevo');
const crypto = require('crypto');
const translateHandler = require('./translate');
const facebookCampaign = require('./facebookCampaign');
const notificationModule = require('./notifications');
const radioModule = require('./radio');
const verificationModule = require('./verification');
const pastorModule = require('./pastor');
const { defineSecret } = require('firebase-functions/params');
const { signUpload } = require('./cloudinary');
const cloudinaryApiSecret = defineSecret('CLOUDINARY_API_SECRET');
const brevoApiKey = defineSecret('BREVO_API_KEY');

if (!admin.apps.length) {
  admin.initializeApp();
}
// A single undefined field used to reject an otherwise valid wallet or
// checkout write with an opaque internal error. Ignoring undefined values is
// safer than letting a display-only field block a payment record.
try {
  admin.firestore().settings({ ignoreUndefinedProperties: true });
} catch (error) {
  console.warn('Firestore settings were already initialised:', error && error.message);
}

const verseBank = require('./verse-bank');

/* Notifications must look identical on every surface: the web push card, the
   Android shade and the notification the installed PWA draws. Absolute URLs
   are required by the Web Push and APNs transports, so they are built once
   here instead of being left as page-relative paths (which silently lose
   their icon on Android). */
const SITE_URL = process.env.PD_SITE_URL || 'https://prayerdome.net';
const PUSH_ICON = SITE_URL + '/assets/logo-192.png';
const PUSH_BADGE = SITE_URL + '/assets/notification-badge-96.png';

function absoluteUrl(value, fallback) {
  if (!value || typeof value !== 'string') return fallback || SITE_URL + '/index.html';
  if (/^https?:\/\//i.test(value)) return value;
  return SITE_URL + (value.charAt(0) === '/' ? value : '/' + value);
}

function normaliseKind(value) {
  const raw = String(value || 'general').toLowerCase();
  const aliases = { scripture: 'verse', urgent: 'general', announcement: 'news', notice: 'news' };
  const kind = aliases[raw] || raw;
  return ['verse', 'live', 'news', 'prayer', 'sermon', 'devotional', 'event', 'general'].includes(kind)
    ? kind
    : 'general';
}

/**
 * Filter devices by the member's category switches and split them into the
 * branded-sound and silent Android channel audiences. Android cannot change a
 * channel's sound after creation, so both channel ids exist and the payload
 * must name the right one for each recipient.
 */
async function notificationAudience(tokens, kind) {
  if (!tokens.length) return { allowed: [], quiet: new Set() };
  const quiet = new Set();
  try {
    const db = admin.firestore();
    const [prefsSnap, tokenSnap] = await Promise.all([
      db.collection('userNotificationPrefs').get(),
      db.collection('userTokens').get()
    ]);
    const prefsByUser = {};
    prefsSnap.forEach((doc) => {
      const row = doc.data() || {};
      if (row.prefs) prefsByUser[row.uid || doc.id] = row.prefs;
    });
    if (!Object.keys(prefsByUser).length) return { allowed: tokens, quiet };
    const userByToken = {};
    tokenSnap.forEach((doc) => {
      const row = doc.data() || {};
      if (row.token && row.userId) userByToken[row.token] = row.userId;
    });
    // Devotionals live under the member's "Sermons and devotionals" switch;
    // the preference document stores that category as `sermon`.
    const prefKey = kind === 'devotional' ? 'sermon' : kind;
    const allowed = tokens.filter((token) => {
      const prefs = prefsByUser[userByToken[token]];
      if (prefs && prefs[prefKey] === false) return false;
      if (prefs && prefs.sound === false) quiet.add(token);
      return true;
    });
    return { allowed, quiet };
  } catch (error) {
    console.warn('Could not read notification preferences; sending to all:', error.message);
    return { allowed: tokens, quiet };
  }
}

/** Kept for callers that only need the filtered token list. */
async function filterTokensByPreference(tokens, kind) {
  return (await notificationAudience(tokens, kind)).allowed;
}

function linkFor(record) {
  if (record && (record.link || record.url)) return absoluteUrl(record.link || record.url);
  const kind = normaliseKind(record && record.type);
  if (record && record.screen) return absoluteUrl('/' + String(record.screen).replace(/^\/+/, '') + '.html');
  if (kind === 'live') return absoluteUrl('/live.html');
  if (kind === 'news') return absoluteUrl('/news.html');
  if (kind === 'prayer') return absoluteUrl('/prayer.html');
  if (kind === 'sermon' || kind === 'devotional') return absoluteUrl('/sermons.html');
  if (kind === 'event') return absoluteUrl('/events.html');
  if (kind === 'verse') return absoluteUrl('/bible.html');
  return absoluteUrl('/index.html');
}

/* One Android channel per notification category, matching the channels the app
   creates in assets/pd-app.js. A channel owns its importance and lock-screen
   visibility, so a member can mute events without missing a live service. */
const ANDROID_CHANNELS = {
  verse: 'prayer_dome_verse_v2',
  live: 'prayer_dome_live_v2',
  prayer: 'prayer_dome_prayer_v2',
  news: 'prayer_dome_news_v2',
  sermon: 'prayer_dome_sermon_v2',
  devotional: 'prayer_dome_sermon_v2',
  event: 'prayer_dome_events_v2',
  general: 'prayer_dome_general_v2'
};

function pushMessage({ tokens, title, body, image, kind, link, id, tag, quiet }) {
  const message = {
    tokens,
    notification: {
      title: title || 'Prayer Dome',
      body: body || '',
      ...(image ? { image: absoluteUrl(image) } : {})
    },
    data: {
      // FCM data values must all be strings.
      url: absoluteUrl(link),
      link: absoluteUrl(link),
      title: String(title || 'Prayer Dome'),
      body: String(body || ''),
      kind: normaliseKind(kind),
      id: String(id || ''),
      tag: String(tag || ('pd-' + (id || Date.now())))
    },
    webpush: {
      // High urgency wakes a sleeping phone; a day of TTL means a device that
      // was off overnight still receives the message when it comes back.
      headers: { Urgency: 'high', TTL: '86400' },
      fcmOptions: { link: absoluteUrl(link) },
      notification: {
        icon: PUSH_ICON,
        badge: PUSH_BADGE,
        ...(image ? { image: absoluteUrl(image) } : {}),
        tag: String(tag || ('pd-' + (id || Date.now()))),
        vibrate: [180, 90, 180],
        ...(normaliseKind(kind) === 'verse' ? {
          actions: [
            { action: 'read', title: 'Read in Bible' },
            { action: 'pray', title: 'Pray now' }
          ]
        } : {})
      }
    },
    android: {
      priority: 'high',
      notification: {
        // The client creates both variants on first launch. A member who turns
        // the sound off receives the quiet channel instead; OS channel settings
        // remain the final authority on the device.
        channelId: (ANDROID_CHANNELS[normaliseKind(kind)] || 'prayer_dome_general_v2') + (quiet ? '_quiet' : ''),
        icon: 'ic_notification',
        color: '#0A4D9B',
        sound: quiet ? null : 'pd_notification_chime'
      }
    },
    apns: {
      payload: { aps: { sound: 'default', 'mutable-content': 1 } }
    }
  };
  return message;
}

async function disableDeadTokens(response, tokens) {
  if (!response || !response.failureCount) return;
  const dead = [];
  response.responses.forEach((entry, index) => {
    if (entry.success) return;
    const code = (entry.error && entry.error.code) || '';
    if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token')) {
      dead.push(tokens[index]);
    }
  });
  if (!dead.length) return;
  const db = admin.firestore();
  for (const token of dead) {
    try {
      const snap = await db.collection('userTokens').where('token', '==', token).get();
      snap.forEach((doc) => doc.ref.update({ active: false, invalidReason: 'token_expired' }));
    } catch (error) {
      console.warn('Could not retire an expired token:', error.message);
    }
  }
}

/**
 * Token-bearing push records are admin-only by rule, so the open app cannot
 * read them. Write a token-free mirror with a deterministic id instead. The
 * same id is used by the admin console, so a broadcast appears once in every
 * bell whether it was queued from the dashboard or by a Cloud Function.
 */
async function mirrorPublicNotification(notification, id) {
  if (!id || notification.inApp === false) return;
  const title = notification.title || 'Prayer Dome';
  const body = notification.message || notification.body || '';
  if (!title && !body) return;
  const kind = normaliseKind(notification.type || notification.kind);
  const link = linkFor(notification);
  await admin.firestore().doc(`publicNotifications/${id}`).set({
    title,
    message: body,
    type: kind,
    link: link || null,
    inApp: true,
    status: 'in-app',
    sourceId: id,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}

/**
 * Fan one notification out to both channel audiences, in FCM-sized chunks.
 * The two groups never overlap, so a device cannot receive the same card
 * twice with different sounds.
 */
async function sendPushAudience(audience, base) {
  let successCount = 0;
  let failureCount = 0;
  const groups = [
    { tokens: audience.allowed.filter((token) => !audience.quiet.has(token)), quiet: false },
    { tokens: audience.allowed.filter((token) => audience.quiet.has(token)), quiet: true }
  ];
  for (const group of groups) {
    if (!group.tokens.length) continue;
    const message = pushMessage({ ...base, tokens: group.tokens, quiet: group.quiet });
    for (let i = 0; i < group.tokens.length; i += 500) {
      const chunk = group.tokens.slice(i, i + 500);
      const response = await admin.messaging().sendEachForMulticast({ ...message, tokens: chunk });
      successCount += response.successCount;
      failureCount += response.failureCount;
      await disableDeadTokens(response, chunk);
    }
  }
  return { successCount, failureCount };
}

// Dynamic social sharing pages for news and testimony links.
exports.share = functions.https.onRequest((req, res) => shareHandler(req, res));

// Same-origin relay for the app's auto-translation tier (pd-i18n.js sends
// batches of text the reviewed phrase pack does not cover yet). See
// functions/translate.js for the plain module this wraps — the identical
// module also runs as api/translate.js on Vercel.
exports.translate = functions.https.onRequest((req, res) => translateHandler(req, res));

// ==========================================
// Brevo email (support newsletter)
// ==========================================
// Verification is handled exclusively by the six-digit registration service
// below. There is deliberately no link-based verification callable: a second
// delivery path would make it possible for one account to receive two kinds of
// proof and for an old link to outlive the code that replaced it.

// Registration email verification codes.
// ---------------------------------------------------------------------------
// Firebase's client sign-up proves the password, not that the person owns the
// address. A newly registered account stays `registrationPending` until the
// owner enters a six-digit code that was generated here and delivered by
// Brevo. Only a salted hash is stored, codes expire, resends are throttled and
// a wrong code burns one of five attempts. The code is never returned to the
// client and never written to a log.
const REG_CODE_TTL_MS = 10 * 60 * 1000;
const REG_CODE_RESEND_MS = 60 * 1000;
const REG_CODE_MAX_SENDS = 5;
const REG_CODE_MAX_ATTEMPTS = 5;
const registrationCodeSends = new Map();

function registrationCodeHash(code, salt, algorithm) {
  // New records use scrypt, so a leaked database is not enough to brute-force a
  // six-digit code offline. SHA-256 remains only to verify records created
  // before this change, which expire within ten minutes.
  if (algorithm !== 'scrypt') {
    return crypto.createHash('sha256').update(salt + ':' + code).digest('hex');
  }
  return crypto.scryptSync(String(code), String(salt), 32, { N: 16384, r: 8, p: 1 }).toString('hex');
}

function registrationDeliveryMessage(error) {
  const code = String(error && error.code || '');
  if (code === 'not_configured') {
    return 'Email verification is not configured on this deployment. Please contact info@prayerdome.net.';
  }
  if (code === 'auth_failed') {
    return 'The email service could not authenticate. Please contact info@prayerdome.net so the mail credentials can be checked.';
  }
  if (code === 'sender_not_verified') {
    return 'The Prayer Dome sender address is not verified with the mail service. Please contact info@prayerdome.net.';
  }
  if (code === 'rate_limited') {
    return 'The mail service is busy right now. Please wait a few minutes and request a new code.';
  }
  if (code === 'provider_error' || code === 'unreachable') {
    return 'The verification email could not be sent just now. Please try again in a few minutes.';
  }
  return 'The verification email could not be sent. Please try again, or contact info@prayerdome.net if it continues.';
}

function registrationCodeRetryAfter(record, now) {
  const last = record && record.lastSentAt && typeof record.lastSentAt.toMillis === 'function'
    ? record.lastSentAt.toMillis()
    : 0;
  return last ? Math.max(0, Math.ceil((REG_CODE_RESEND_MS - (now - last)) / 1000)) : 0;
}

function allowRegistrationCodeSend(uid) {
  const now = Date.now();
  const last = registrationCodeSends.get(uid) || 0;
  if (now - last < REG_CODE_RESEND_MS) return false;
  registrationCodeSends.set(uid, now);
  if (registrationCodeSends.size > 2000) {
    for (const [key, at] of registrationCodeSends) {
      if (now - at > REG_CODE_RESEND_MS * 2) registrationCodeSends.delete(key);
    }
  }
  return true;
}

exports.sendRegistrationVerificationCode = functions.runWith({ secrets: [brevoApiKey] }).https.onCall(async (data, context) => {
  if (!context.auth || !context.auth.token.email) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in before requesting a registration code.');
  }
  if (context.auth.token.email_verified) {
    return { sent: false, reason: 'already-verified' };
  }
  const uid = context.auth.uid;
  const email = String(context.auth.token.email).trim().toLowerCase();
  if (!allowRegistrationCodeSend(uid)) {
    throw new functions.https.HttpsError('resource-exhausted', 'Please wait a minute before requesting another code.', { retryAfterSeconds: 60 });
  }

  const db = admin.firestore();
  const now = Date.now();
  const ref = db.collection('registrationVerification').doc(uid);
  let previous = {};
  try {
    const existing = await ref.get();
    previous = existing.exists ? existing.data() || {} : {};
  } catch (error) {
    registrationCodeSends.delete(uid);
    throw new functions.https.HttpsError('unavailable', 'The verification record could not be checked.');
  }

  const retryAfter = registrationCodeRetryAfter(previous, now);
  if (retryAfter > 0) {
    registrationCodeSends.delete(uid);
    throw new functions.https.HttpsError('resource-exhausted',
      'Please wait ' + retryAfter + ' seconds before requesting another code.', { retryAfterSeconds: retryAfter });
  }

  const windowStart = previous.windowStartedAt && typeof previous.windowStartedAt.toMillis === 'function'
    ? previous.windowStartedAt.toMillis()
    : 0;
  const sameWindow = windowStart && now - windowStart < 60 * 60 * 1000;
  const sends = sameWindow ? (Number(previous.sends) || 0) : 0;
  if (sameWindow && sends >= REG_CODE_MAX_SENDS) {
    registrationCodeSends.delete(uid);
    throw new functions.https.HttpsError('resource-exhausted', 'Too many verification emails. Please try again in an hour.', { retryAfterSeconds: 3600 });
  }

  let name = String((data && data.name) || context.auth.token.name || '').slice(0, 80);
  try {
    const profile = await db.collection('users').doc(uid).get();
    if (profile.exists && profile.data().fullName) name = String(profile.data().fullName).slice(0, 80);
  } catch (error) { /* the account name is optional */ }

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
    windowStartedAt: sameWindow && previous.windowStartedAt
      ? previous.windowStartedAt
      : admin.firestore.Timestamp.fromMillis(now),
    lastSentAt: admin.firestore.Timestamp.fromMillis(now),
    expiresAt: admin.firestore.Timestamp.fromMillis(now + REG_CODE_TTL_MS),
    consumed: false,
    deliveryStatus: 'sending',
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };

  // Reserve the code before handing it to the mail provider. If the message is
  // accepted but this write failed, the member would receive a code that can
  // never verify — so storage comes first. A failed delivery deletes the
  // record again, so no usable code is left behind.
  try {
    await ref.set(sendRecord, { merge: true });
  } catch (error) {
    registrationCodeSends.delete(uid);
    console.error('Registration code could not be stored:', error.message);
    throw new functions.https.HttpsError('internal', 'The verification code could not be prepared. Please try again.');
  }

  // The delivery log records the request and the provider response, never the
  // code itself. Retrying this row would send a code the server no longer
  // knows, so it is informational and the member must request a new one.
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
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  } catch (error) {
    console.warn('Verification delivery could not be logged:', error.message);
  }

  let delivery;
  try {
    delivery = await brevo.sendRegistrationCodeEmail({
      email,
      name,
      code,
      minutes: REG_CODE_TTL_MS / 60000,
      env: process.env
    });
  } catch (error) {
    registrationCodeSends.delete(uid);
    await ref.delete().catch(() => {});
    await logRef.set({
      status: 'failed',
      lastError: registrationDeliveryMessage(error),
      failureReason: registrationDeliveryMessage(error),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});
    console.error('Registration code email failed:', error && (error.code || error.message));
    throw new functions.https.HttpsError('unavailable', registrationDeliveryMessage(error));
  }
  if (!delivery || delivery.sent !== true) {
    registrationCodeSends.delete(uid);
    await ref.delete().catch(() => {});
    await logRef.set({
      status: 'failed',
      lastError: 'Email verification is not configured on this deployment.',
      failureReason: 'Email verification is not configured on this deployment.',
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});
    throw new functions.https.HttpsError('failed-precondition',
      'Email verification is not configured on this deployment. Please contact info@prayerdome.net.');
  }

  try {
    await Promise.all([
      ref.set({
        deliveryStatus: 'accepted',
        provider: 'brevo',
        providerMessageId: String(delivery.messageId || ''),
        acceptedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true }),
      logRef.set({
        status: 'accepted',
        providerStatus: 'accepted',
        provider: 'brevo',
        providerMessageId: String(delivery.messageId || ''),
        acceptedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true })
    ]);
  } catch (error) {
    // The code is already stored and the member has the message; a logging
    // failure must not make the request look unsuccessful.
    console.warn('Registration code delivery could not be logged:', error.message);
  }

  return {
    sent: true,
    expiresInSeconds: REG_CODE_TTL_MS / 1000,
    resendAfterSeconds: REG_CODE_RESEND_MS / 1000
  };
});

exports.verifyRegistrationCode = functions.https.onCall(async (data, context) => {
  if (!context.auth || !context.auth.token.email) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in before verifying your registration.');
  }
  if (context.auth.token.email_verified) return { verified: true, alreadyVerified: true };
  const uid = context.auth.uid;
  const email = String(context.auth.token.email).trim().toLowerCase();
  const code = String((data && data.code) || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) {
    throw new functions.https.HttpsError('invalid-argument', 'Enter the six-digit code from your email.');
  }

  const db = admin.firestore();
  const ref = db.collection('registrationVerification').doc(uid);
  const outcome = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) {
      throw new functions.https.HttpsError('failed-precondition', 'Request a new verification code.');
    }
    const record = snapshot.data() || {};
    if (String(record.email || '').toLowerCase() !== email) {
      throw new functions.https.HttpsError('permission-denied', 'This code was issued to a different email address.');
    }
    if (record.consumed === true) {
      throw new functions.https.HttpsError('failed-precondition', 'This code has already been used. Request a new one.');
    }
    const expires = record.expiresAt && typeof record.expiresAt.toMillis === 'function' ? record.expiresAt.toMillis() : 0;
    if (!expires || Date.now() > expires) {
      throw new functions.https.HttpsError('deadline-exceeded', 'This code has expired. Request a new one.');
    }
    const attempts = Number(record.attempts) || 0;
    if (attempts >= REG_CODE_MAX_ATTEMPTS) {
      throw new functions.https.HttpsError('resource-exhausted', 'Too many incorrect attempts. Request a new code.');
    }

    const supplied = registrationCodeHash(code, String(record.salt || ''), record.hashAlgo);
    const expected = String(record.codeHash || '');
    const matches = expected.length === supplied.length &&
      crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(supplied, 'utf8'));
    if (!matches) {
      const nextAttempts = attempts + 1;
      const remaining = Math.max(0, REG_CODE_MAX_ATTEMPTS - nextAttempts);
      transaction.set(ref, {
        attempts: nextAttempts,
        lastAttemptAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      return { ok: false, remaining: remaining };
    }

    // Consume inside the same transaction that checked the code, so two taps
    // cannot both pass and a used code can never verify a second account.
    transaction.set(ref, {
      consumed: true,
      consumedAt: admin.firestore.FieldValue.serverTimestamp(),
      attempts: attempts + 1
    }, { merge: true });
    return { ok: true };
  });

  if (!outcome.ok) {
    throw new functions.https.HttpsError('invalid-argument',
      outcome.remaining
        ? 'That code is incorrect. ' + outcome.remaining + ' attempt' + (outcome.remaining === 1 ? '' : 's') + ' left.'
        : 'Too many incorrect attempts. Request a new code.');
  }

  try {
    await admin.auth().updateUser(uid, { emailVerified: true });
  } catch (error) {
    await ref.set({ consumed: false }, { merge: true }).catch(() => {});
    console.error('Could not mark the account email verified:', error.message);
    throw new functions.https.HttpsError('internal', 'The account could not be verified. Please try again.');
  }
  await db.collection('users').doc(uid).set({
    emailVerified: true,
    emailVerifiedAt: admin.firestore.FieldValue.serverTimestamp(),
    registrationPending: false,
    registrationComplete: true,
    registrationCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  await ref.set({
    consumed: true,
    completedAt: admin.firestore.FieldValue.serverTimestamp(),
    codeHash: admin.firestore.FieldValue.delete(),
    salt: admin.firestore.FieldValue.delete()
  }, { merge: true });

  // Welcome mail is a notification like any other: branded, logged in the
  // outbox and sent once per account. A failure here must never undo a
  // successful verification.
  try {
    await notificationModule.deliverEvent({
      event: 'welcome',
      eventId: 'evt_welcome_' + uid,
      userId: uid,
      values: { name: context.auth.token.name || '' },
      link: '/account.html'
    });
  } catch (error) {
    console.warn('Welcome email could not be queued:', error && error.message);
  }

  return { verified: true };
});

// Expired verification records are useless and contain a protected code hash
// plus the email address. Remove them on a schedule so the collection cannot
// grow without limit and an old code can never become usable again.
exports.cleanupRegistrationVerification = functions.pubsub
  .schedule('every 60 minutes')
  .timeZone('Africa/Lusaka')
  .onRun(async () => {
    const db = admin.firestore();
    const cutoff = admin.firestore.Timestamp.fromMillis(Date.now());
    let removed = 0;
    try {
      const snapshot = await db.collection('registrationVerification')
        .where('expiresAt', '<', cutoff)
        .limit(400)
        .get();
      if (snapshot.empty) return null;
      const batch = db.batch();
      snapshot.forEach((entry) => batch.delete(entry.ref));
      await batch.commit();
      removed = snapshot.size;
    } catch (error) {
      console.warn('Expired verification cleanup failed:', error.message);
    }
    return removed ? { removed: removed } : null;
  });

// Newsletter / updates signup used by the support page. The same handler runs
// through api/system.js on Vercel; this export gives Firebase Hosting parity.
exports.brevoSubscribe = functions.runWith({ secrets: [brevoApiKey] }).https.onRequest((req, res) => {
  brevo.newsletterHandler(req, res);
});

// Account security email.
// ---------------------------------------------------------------------------
// Password resets use a one-time Firebase link delivered through the same
// Brevo infrastructure and branded template as every other message. The
// callable deliberately gives the same answer whether or not the address has an
// account, so it cannot be used to enumerate members.
const authEmailHits = new Map();
function allowAuthEmail(key, windowMs, max) {
  const now = Date.now();
  const entry = (authEmailHits.get(key) || []).filter((at) => now - at < windowMs);
  if (entry.length >= max) { authEmailHits.set(key, entry); return false; }
  entry.push(now);
  authEmailHits.set(key, entry);
  if (authEmailHits.size > 5000) {
    for (const [name, times] of authEmailHits) {
      if (!times.some((at) => now - at < windowMs)) authEmailHits.delete(name);
    }
  }
  return true;
}

function accountDeviceLabel(value) {
  return String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 160);
}

exports.requestPasswordReset = functions.runWith({ secrets: [brevoApiKey] }).https.onCall(async (data) => {
  const email = brevo.cleanEmail(data && data.email);
  const configured = brevo.isConfigured(process.env);
  // Same response for invalid, missing and existing addresses.
  const answer = { ok: true, delivery: configured ? 'email' : 'fallback' };
  if (!email) return answer;
  if (!allowAuthEmail('reset:' + email, 15 * 60 * 1000, 3)) return answer;
  let user;
  try {
    user = await admin.auth().getUserByEmail(email);
  } catch (error) {
    return answer;
  }
  if (!user || user.disabled) return answer;
  if (!configured) return { ok: true, delivery: 'fallback' };

  let link;
  try {
    link = await admin.auth().generatePasswordResetLink(email, {
      url: SITE_URL + '/account?reset=1'
    });
  } catch (error) {
    console.warn('Password reset link could not be generated:', error.code || error.message);
    return { ok: true, delivery: 'fallback' };
  }
  try {
    const result = await notificationModule.sendPasswordResetEmail({
      to: email,
      name: user.displayName || '',
      link: link,
      userId: user.uid
    });
    return { ok: true, delivery: result && result.sent ? 'email' : 'fallback' };
  } catch (error) {
    console.warn('Password reset email failed:', error.code || error.message);
    return { ok: true, delivery: 'fallback' };
  }
});

exports.notifyNewLogin = functions.runWith({ secrets: [brevoApiKey] }).https.onCall(async (data, context) => {
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in to update your account security notices.');
  }
  if (!context.auth.token.email_verified) return { notified: false, reason: 'email-unverified' };
  const uid = context.auth.uid;
  const rawDevice = accountDeviceLabel(data && data.deviceId);
  if (!rawDevice) return { notified: false, reason: 'missing-device' };
  if (!allowAuthEmail('login:' + uid, 60 * 60 * 1000, 4)) return { notified: false, reason: 'rate-limited' };

  const db = admin.firestore();
  const fingerprint = crypto.createHash('sha256').update(uid + ':' + rawDevice).digest('hex');
  const deviceRef = db.collection('knownDevices').doc(uid).collection('devices').doc(fingerprint);
  try {
    const known = await deviceRef.get();
    if (known.exists) {
      await deviceRef.set({ lastSeenAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      return { notified: false, reason: 'known-device' };
    }
    await deviceRef.set({
      label: accountDeviceLabel(data && data.label) || 'A new browser or device',
      platform: accountDeviceLabel(data && data.platform),
      firstSeenAt: admin.firestore.FieldValue.serverTimestamp(),
      lastSeenAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (error) {
    console.warn('Could not record the sign-in device:', error.message);
    return { notified: false, reason: 'record-unavailable' };
  }

  const result = await notificationModule.deliverEvent({
    event: 'new_login',
    eventId: 'evt_new_login_' + uid + '_' + Date.now().toString(36),
    userId: uid,
    values: {
      device: accountDeviceLabel(data && data.label) || 'A new browser or device',
      date: new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lusaka' }) + ' (Lusaka time)'
    },
    link: '/account.html'
  });
  return { notified: Boolean(result && result.sent), reason: result && result.reason || '' };
});

exports.notifyPasswordChanged = functions.runWith({ secrets: [brevoApiKey] }).https.onCall(async (data, context) => {
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in to update your account security notices.');
  }
  const uid = context.auth.uid;
  if (!allowAuthEmail('password:' + uid, 10 * 60 * 1000, 2)) return { notified: false, reason: 'rate-limited' };
  const result = await notificationModule.deliverEvent({
    event: 'password_changed',
    eventId: 'evt_password_changed_' + uid + '_' + Date.now().toString(36),
    userId: uid,
    values: {
      device: accountDeviceLabel(data && data.device) || '',
      date: new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lusaka' }) + ' (Lusaka time)'
    },
    link: '/account.html'
  });
  return { notified: Boolean(result && result.sent), reason: result && result.reason || '' };
});

// ==========================================
// Secure Server-Side Cloudinary Signing
// ==========================================
// Call this from the client to get a secure upload signature.
// The API secret never leaves the server.
exports.getCloudinarySignature = functions.runWith({ secrets: [cloudinaryApiSecret] }).https.onCall((data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError(
      'unauthenticated',
      'You must be signed in to perform this action.'
    );
  }

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = cloudinaryApiSecret.value();

  if (!cloudName || !apiKey || !apiSecret) {
    throw new functions.https.HttpsError(
      'failed-precondition', 'Media uploads are not configured. Contact an administrator.'
    );
  }

  // Never sign caller-supplied folders or presets: that would let members
  // upload into administrator-controlled namespaces or use privileged presets.
  const params = {
    timestamp: Math.floor(Date.now() / 1000),
    upload_preset: process.env.CLOUDINARY_UPLOAD_PRESET || 'live_streams',
    folder: `user_uploads/${context.auth.uid}`
  };
  return { ...params, signature: signUpload(params, apiSecret), apiKey, cloudName };
});

// ==========================================
// Scheduled Devotional Dispatcher
// ==========================================
// Runs once per day (configure the schedule in Firebase Console
// after deploying). Loads today's devotional from Firestore and
// sends a notification to all users who opted in.
exports.dailyDevotionalNotification = functions.pubsub
  .schedule('0 6 * * *') // 06:00 UTC daily — adjust to your timezone
  .timeZone('Africa/Lusaka')
  .onRun(async () => {
    const db = admin.firestore();
    const today = new Date().toISOString().split('T')[0];

    try {
      const devQ = await db.collection('devotionals')
        .where('publishDate', '==', today)
        .limit(1)
        .get();

      if (devQ.empty) {
        console.log('No devotional scheduled for today:', today);
        return null;
      }

      const dev = devQ.docs[0].data();
      const tokensSnap = await db.collection('userTokens')
        .where('active', '!=', false)
        .get();

      const tokens = [];
      const seenTokens = new Set();
      tokensSnap.forEach(doc => {
        const d = doc.data();
        if (d.token && d.notifications !== false && !seenTokens.has(d.token)) {
          seenTokens.add(d.token);
          tokens.push(d.token);
        }
      });

      if (tokens.length === 0) {
        console.log('No active push tokens for devotional dispatch.');
        return null;
      }

      // Respect the member's "Sermons and devotionals" switch, exactly like a
      // dashboard announcement does.
      const audience = await notificationAudience(tokens, 'devotional');
      if (!audience.allowed.length) {
        console.log('Every device muted devotionals; nothing to send.');
        return null;
      }

      const response = await sendPushAudience(audience, {
        title: 'Daily Devotional — Prayer Dome',
        body: dev.title ? `${dev.title}: ${dev.thought ? dev.thought.substring(0, 80) + '…' : 'Read today\'s word.'}` : 'Your daily devotional is ready.',
        kind: 'devotional',
        link: '/sermons.html',
        id: `devotional-${today}`,
        tag: `pd-devotional-${today}`
      });
      console.log(`Devotional notification sent to ${response.successCount}/${audience.allowed.length} devices.`);

      // Log the dispatch.
      await db.collection('devotionalLogs').add({
        date: today,
        title: dev.title,
        sentCount: response.successCount,
        failureCount: response.failureCount,
        dispatchedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return null;
    } catch (err) {
      console.error('Daily devotional dispatch failed:', err);
      return null;
    }
  });

// ==========================================
// Prayer Reminder Notification Scheduler
// ==========================================
// Users can schedule a daily prayer reminder time. This function
// runs every 15 minutes and sends reminders to users whose
// reminder time matches the current window.
exports.prayerReminderDispatch = functions.pubsub
  .schedule('*/15 * * * *')
  .timeZone('Africa/Lusaka')
  .onRun(async () => {
    const db = admin.firestore();
    // Date#getHours() is UTC, even inside a scheduled function. Compute the
    // wall clock in each member's own timezone instead, or every reminder
    // fires at the wrong hour. The ministry default is Africa/Lusaka.
    const formatters = {};
    const clockIn = (timeZone) => {
      const tz = timeZone || 'Africa/Lusaka';
      if (!formatters[tz]) {
        formatters[tz] = new Intl.DateTimeFormat('en-GB', {
          timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', hour12: false
        });
      }
      const parts = formatters[tz].formatToParts(new Date());
      const at = (type) => (parts.find((p) => p.type === type) || {}).value;
      return {
        date: `${at('year')}-${at('month')}-${at('day')}`,
        minutes: (parseInt(at('hour'), 10) || 0) * 60 + (parseInt(at('minute'), 10) || 0)
      };
    };
    const baseClock = clockIn('Africa/Lusaka');
    const localDate = baseClock.date;

    try {
      const usersSnap = await db.collection('userReminders').get();
      const due = [];
      usersSnap.forEach((doc) => {
        const row = doc.data() || {};
        if (row.notifications === false || !row.reminderTime) return;
        const clock = clockIn(row.timeZone);
        if (row.lastSentDate === clock.date) return;      // already sent today
        const [rh, rm] = String(row.reminderTime).split(':').map(Number);
        if (!Number.isFinite(rh) || !Number.isFinite(rm)) return;
        const target = rh * 60 + rm;
        // The scheduler runs every quarter hour. Send in the 15-minute window
        // *after* the chosen minute, never before it, and only once a day.
        const after = (clock.minutes - target + 1440) % 1440;
        if (after <= 14) due.push({ id: doc.id, ...row, clockDate: clock.date });
      });

      if (!due.length) return null;

      // Resolve every reminder to that member's registered devices, honouring
      // the category switch they set on the account page.
      const [tokenSnap, prefsSnap] = await Promise.all([
        db.collection('userTokens').get(),
        db.collection('userNotificationPrefs').get()
      ]);
      const tokensByUser = {};
      const seenTokens = {};
      tokenSnap.forEach((doc) => {
        const row = doc.data() || {};
        if (!row.token || row.active === false) return;
        // The same token is stored twice (owner alias + device doc); send once.
        if (seenTokens[row.token]) return;
        seenTokens[row.token] = true;
        (tokensByUser[row.userId] = tokensByUser[row.userId] || []).push(row.token);
      });
      const prefsByUser = {};
      prefsSnap.forEach((doc) => {
        const row = doc.data() || {};
        if (row.prefs) prefsByUser[row.uid || doc.id] = row.prefs;
      });

      const recipients = [];
      due.forEach((row) => {
        const prefs = prefsByUser[row.userId || row.id];
        if (prefs && prefs.prayer === false) return;
        const tokens = tokensByUser[row.userId || row.id] || (row.fcmToken ? [row.fcmToken] : []);
        tokens.forEach((token) => recipients.push({ token, userId: row.userId || row.id, reminderId: row.id }));
      });
      if (!recipients.length) return null;

      const message = pushMessage({
        tokens: recipients.map((r) => r.token),
        title: 'Prayer Time — Prayer Dome',
        body: 'Take a moment to lift your requests to God. He is listening.',
        kind: 'prayer',
        link: '/prayer.html',
        tag: 'pd-reminder-' + localDate,
        id: 'reminder-' + localDate
      });
      const response = await admin.messaging().sendEachForMulticast(message);
      console.log(`Prayer reminders sent to ${response.successCount}/${recipients.length} devices.`);

      const sentUsers = new Set();
      const batch = db.batch();
      const sentDates = {};
      due.forEach((row) => { sentDates[row.id] = row.clockDate; });
      recipients.forEach((recipient, index) => {
        if (response.responses[index] && response.responses[index].success) sentUsers.add(recipient.reminderId);
        batch.set(db.collection('reminderLogs').doc(), {
          userId: recipient.userId,
          sentAt: admin.firestore.FieldValue.serverTimestamp(),
          success: !!(response.responses[index] && response.responses[index].success)
        });
      });
      sentUsers.forEach((id) => batch.set(db.collection('userReminders').doc(id), {
        lastSentDate: sentDates[id] || localDate,
        lastSentAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true }));
      await batch.commit();
      return null;
    } catch (err) {
      console.error('Prayer reminder dispatch failed:', err);
      return null;
    }
  });

// ==========================================
// Send Push Notification
// ==========================================
// The admin console writes one `notifications` document containing the title,
// message, link and the device tokens to reach. This trigger fans it out to
// FCM. It is idempotent: an edited or re-saved document is never sent twice.
exports.sendPushNotification = functions.firestore
  .document('notifications/{notificationId}')
  .onCreate(async (snap, context) => {
    const notification = snap.data() || {};
    if (notification.status === 'sent' || notification.status === 'sending') return null;

    const tokens = Array.isArray(notification.tokens) ? notification.tokens : [];
    const validTokens = [...new Set(tokens.filter((token) => typeof token === 'string' && token.length > 20))];

    if (!validTokens.length) {
      console.log('Notification has no recipients; leaving it in-app only.');
      await snap.ref.set({ status: 'in-app', recipients: 0 }, { merge: true });
      return null;
    }

    const title = notification.title || 'Prayer Dome';
    const body = notification.message || notification.body || '';
    const kind = normaliseKind(notification.type || notification.kind);
    const link = linkFor(notification);
    // Open apps read the bell mirror; FCM reaches devices that are closed.
    // Keep both halves of one notification under the same deterministic id.
    try {
      await mirrorPublicNotification({ ...notification, type: kind, link }, context.params.notificationId);
    } catch (error) {
      console.warn('Could not mirror notification into the in-app centre:', error.message);
    }
    const audience = await notificationAudience(validTokens, kind);
    if (!audience.allowed.length) {
      console.log('Every registered device muted this category; notification stays in-app.');
      await snap.ref.set({ status: 'in-app', recipients: 0, filteredByPreference: true }, { merge: true });
      return null;
    }
    const base = {
      title,
      body,
      image: notification.image || notification.imageUrl || null,
      kind,
      link,
      id: context.params.notificationId,
      tag: notification.tag || ('pd-' + context.params.notificationId)
    };

    try {
      await snap.ref.set({ status: 'sending' }, { merge: true });
      // Branded-sound and silent recipients are sent in separate multicast
      // batches because Android's channel id is part of the payload.
      const { successCount, failureCount } = await sendPushAudience(audience, base);
      console.log(`Notification "${title}" sent to ${successCount} devices, failed: ${failureCount}`);
      await snap.ref.set({
        status: 'sent',
        sentAt: admin.firestore.FieldValue.serverTimestamp(),
        successCount,
        failureCount,
        link
      }, { merge: true });

      return { successCount, failureCount };
    } catch (error) {
      console.error('Error sending notifications:', error);
      await snap.ref.set({ status: 'failed', error: error.message }, { merge: true });
      return null;
    }
  });

// Test notification handler — powers the admin's "test my device" button.
exports.sendTestNotification = functions.firestore
  .document('test_notifications/{testId}')
  .onCreate(async (snap, context) => {
    const test = snap.data() || {};
    const token = test.token;
    if (!token) return null;

    const link = absoluteUrl(test.link || '/account.html');
    const message = {
      token,
      ...pushMessage({
        tokens: [token],
        title: test.title || 'Prayer Dome test notification',
        body: test.message || 'Notifications are working on this device.',
        kind: 'general',
        link,
        id: context.params.testId,
        tag: 'pd-test-' + context.params.testId
      })
    };
    delete message.tokens;

    try {
      const response = await admin.messaging().send(message);
      console.log('Test notification sent:', response);
      await snap.ref.set({
        status: 'sent',
        sentAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      return response;
    } catch (error) {
      console.error('Test notification failed:', error);
      await snap.ref.set({ status: 'failed', error: error.message }, { merge: true });
      return null;
    }
  });

// ==========================================
// Scheduled daily verse push
// ==========================================
// Works when the app is closed. Every member who switched verse alerts on has a
// `userVerseSettings/{uid}` document (the app mirrors its local settings there)
// with their four slot times and timezone. This function wakes every 15
// minutes, finds the slots that are due in each member's own timezone, and
// sends the same branded verse card the service worker would have drawn.
//
// An administrator can override the verse for a day by writing
// `verseSchedule/{YYYY-MM-DD}` with { text, reference, translation, slots }.
exports.dailyVerseDispatch = functions.pubsub
  .schedule('*/15 * * * *')
  .timeZone('Africa/Lusaka')
  .onRun(async () => {
    const db = admin.firestore();
    const now = new Date();

    try {
      const settingsSnap = await db.collection('userVerseSettings')
        .where('enabled', '==', true)
        .get();
      if (settingsSnap.empty) return null;

      const specialCache = new Map();
      // A member can mute Scripture alerts on their account page; the bell
      // still shows the verse, but their phone stays quiet.
      const prefsSnap = await db.collection('userNotificationPrefs').get();
      const prefsByUser = {};
      prefsSnap.forEach((doc) => {
        const row = doc.data() || {};
        if (row.prefs) prefsByUser[row.uid || doc.id] = row.prefs;
      });

      for (const doc of settingsSnap.docs) {
        const settings = doc.data() || {};
        const uid = settings.uid || doc.id;
        if (prefsByUser[uid] && prefsByUser[uid].verse === false) continue;
        // getTimezoneOffset() is UTC - local, so Lusaka (UTC+2) is -120.
        const offset = Number.isFinite(Number(settings.timezoneOffset)) ? Number(settings.timezoneOffset) : -120;
        // JavaScript's getTimezoneOffset() is UTC - local, in minutes.
        const local = new Date(now.getTime() - offset * 60000);
        const localMinutes = local.getUTCHours() * 60 + local.getUTCMinutes();
        const localDate = local.toISOString().slice(0, 10);
        const lastSent = settings.lastSent || {};

        const dueSlots = [];
        for (const slot of verseBank.SLOTS) {
          const conf = (settings.slots && settings.slots[slot.id]) || {};
          if (conf.on === false) continue;
          if (lastSent[slot.id] === localDate) continue;
          const [hour, minute] = String(conf.time || slot.defaultTime).split(':').map(Number);
          const due = (Number.isFinite(hour) ? hour : 0) * 60 + (Number.isFinite(minute) ? minute : 0);
          const diff = localMinutes - due;
          if (diff >= 0 && diff <= 14) dueSlots.push({ slot, due });
        }
        if (!dueSlots.length) continue;

        // One verse override lookup per calendar date.
        if (!specialCache.has(localDate)) {
          let special = null;
          try {
            const specialSnap = await db.doc(`verseSchedule/${localDate}`).get();
            if (specialSnap.exists) {
              const value = specialSnap.data() || {};
              if (value.text && value.reference) special = value;
            }
          } catch (error) { /* the override is optional */ }
          specialCache.set(localDate, special);
        }
        const special = specialCache.get(localDate);

        const tokenSnap = await db.collection('userTokens')
          .where('userId', '==', uid)
          .get();
        const tokens = [];
        const seen = new Set();
        tokenSnap.forEach((tokenDoc) => {
          const row = tokenDoc.data() || {};
          if (row.token && row.active !== false && !seen.has(row.token)) {
            seen.add(row.token);
            tokens.push(row.token);
          }
        });
        if (!tokens.length) continue;

        for (const { slot } of dueSlots) {
          // Pass the member's local calendar date, not the UTC instant. The
          // generated bank accepts YYYY-MM-DD and applies the same rotation
          // as the website, service worker and Android widget.
          let verse = verseBank.verseFor(slot.id, localDate);
          if (special && (special.slots === 'all' || String(special.slots || '').includes(slot.id))) {
            verse = {
              ...verse,
              text: special.text,
              reference: special.reference,
              translation: special.translation || 'NIV',
              slotLabel: special.title || verse.slotLabel
            };
          }
          const title = `${verse.slotLabel} · Prayer Dome`;
          const body = `\u201C${verse.text}\u201D\n\u2014 ${verse.reference} (${verse.translation || 'NIV'})`;
          const audience = await notificationAudience(tokens, 'verse');
          try {
            const response = await sendPushAudience(audience, {
              title,
              body,
              kind: 'verse',
              link: '/bible.html?verse=' + encodeURIComponent(verse.reference),
              id: `${localDate}-${slot.id}-${uid}`,
              tag: `pd-verse-${slot.id}-${localDate}`
            });
            await db.collection('verseDispatchLogs').add({
              uid,
              date: localDate,
              slot: slot.id,
              successCount: response.successCount,
              failureCount: response.failureCount,
              dispatchedAt: admin.firestore.FieldValue.serverTimestamp()
            });
          } catch (error) {
            console.error(`Verse dispatch failed for ${uid}/${slot.id}:`, error.message);
          }
          lastSent[slot.id] = localDate;
        }

        await doc.ref.set({ lastSent, lastDispatchAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      }
      return null;
    } catch (error) {
      console.error('Daily verse dispatch failed:', error);
      return null;
    }
  });

// Facebook campaign functions are kept in a dedicated module so Page credentials never reach the browser.
exports.getFacebookCampaignStatus = facebookCampaign.getFacebookCampaignStatus;
exports.generateFacebookCampaign = facebookCampaign.generateFacebookCampaign;
exports.facebookCampaignScheduler = facebookCampaign.facebookCampaignScheduler;

// Support-plan billing, verified payments and wallet credits are served by the
// Vercel endpoint /api/billing (api/billing-server.js), NOT by a Google Cloud
// Function. No billing callable or billing pub/sub job is deployed from here.

// Transactional email + per-member in-app notifications. Every trigger reacts
// to a status that has already been written, and records a deterministic
// outbox row before calling Brevo so a retry can never duplicate a message.
exports.verifyMembership = verificationModule.verifyMembership;
exports.ensureMyCard = verificationModule.ensureMyCard;
exports.reserveMembershipNumber = verificationModule.reserveMembershipNumber;
exports.emailAdmin = notificationModule.emailAdmin;

// Prayer Dome Radio presenter access and live-session controls.
exports.radioPresenterRequest = radioModule.radioPresenterRequest;
exports.radioPresenterDecision = radioModule.radioPresenterDecision;
exports.radioPresenterStart = radioModule.radioPresenterStart;
exports.radioPresenterHeartbeat = radioModule.radioPresenterHeartbeat;
exports.radioPresenterEnd = radioModule.radioPresenterEnd;
exports.radioAdminStop = radioModule.radioAdminStop;
exports.radioPresenterStatus = radioModule.radioPresenterStatus;
exports.radioReportIssue = radioModule.radioReportIssue;
exports.radioAdminHealth = radioModule.radioAdminHealth;
exports.radioSessionWatchdog = radioModule.radioSessionWatchdog;
exports.radioDiscoverySync = radioModule.radioDiscoverySync;
exports.radioDiscoveryScheduler = radioModule.radioDiscoveryScheduler;
exports.membershipNotifications = notificationModule.membershipNotifications;
exports.paymentNotifications = notificationModule.paymentNotifications;
exports.subscriptionNotifications = notificationModule.subscriptionNotifications;
exports.churchIdNotifications = notificationModule.churchIdNotifications;
exports.prayerNotifications = notificationModule.prayerNotifications;
exports.prayerUpdateNotifications = notificationModule.prayerUpdateNotifications;
exports.givingNotifications = notificationModule.givingNotifications;
exports.announcementNotifications = notificationModule.announcementNotifications;
exports.userWelcomeNotifications = notificationModule.userWelcomeNotifications;
exports.testimonyNotifications = notificationModule.testimonyNotifications;
exports.certificateNotifications = notificationModule.certificateNotifications;
exports.examNotifications = notificationModule.examNotifications;
exports.claimNotifications = notificationModule.claimNotifications;
exports.withdrawalNotifications = notificationModule.withdrawalNotifications;
exports.expiringSubscriptionJob = notificationModule.expiringSubscriptionJob;
exports.retryEmailJob = notificationModule.retryEmailJob;
exports.pastorAction = pastorModule.pastorAction;
