'use strict';

/*
 * Server-side membership-card verification & issuance service (Vercel + Node).
 * ===========================================================================
 * Mirrors functions/verification.js so /verify, /membership and /admin work
 * seamlessly on Vercel (/api/verify -> /api/system?op=verify) without requiring
 * Google Cloud Functions or Cloud billing, while keeping Firebase Hosting
 * Cloud Functions parity intact.
 *
 * Canonical collections:
 *   memberships/{uid}                 -> membershipId & status (source of truth)
 *   membershipVerification/{ID}       -> issued card snapshot
 *   membershipVerificationRefs/{token}-> unguessable QR pointer
 *   membershipCounters/{year}         -> atomic ID number counter
 */

const crypto = require('crypto');

const ORGANISATION = 'PRAYER DOME';
const SITE_URL = String(process.env.PD_SITE_URL || 'https://prayerdome.net').replace(/\/+$/, '');

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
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
      throw new HttpError(503, 'failed-precondition', 'FIREBASE_SERVICE_ACCOUNT_JSON is not configured on this deployment.');
    }
  }
  try { admin.firestore().settings({ ignoreUndefinedProperties: true }); } catch (e) {}
  cachedAdmin = admin;
  return admin;
}

function text(value, max) {
  return String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max || 200);
}

function normaliseId(value) {
  return text(value, 40).toUpperCase();
}

function validId(id) {
  return /^[A-Z0-9][A-Z0-9 ._-]{3,39}$/.test(id);
}

function validToken(token) {
  return /^[A-Za-z0-9_-]{16,128}$/.test(token);
}

function dateValue(value) {
  if (!value) return null;
  let date = null;
  try {
    if (typeof value.toDate === 'function') date = value.toDate();
    else if (value.seconds != null) date = new Date(value.seconds * 1000);
    else if (value._seconds != null) date = new Date(value._seconds * 1000);
    else if (typeof value === 'number') date = new Date(value);
    else date = new Date(value);
  } catch (error) { return null; }
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

function iso(value) {
  const date = dateValue(value);
  return date ? date.toISOString() : '';
}

function addMonths(date, months) {
  const copy = new Date(date.getTime());
  copy.setMonth(copy.getMonth() + Math.max(1, Number(months) || 12));
  return copy;
}

function branchName(value) {
  const branch = text(value, 120);
  return !branch || /freedom/i.test(branch) ? ORGANISATION : branch;
}

function categoryLabel() {
  const values = Array.prototype.slice.call(arguments)
    .filter((value) => value != null && String(value).trim() !== '')
    .map((value) => String(value).toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim());
  if (values.some((value) => /\b(pastor|pastoral|reverend|rev|bishop|apostle|evangelist|clergy)\b/.test(value))) return 'PASTOR';
  if (values.some((value) => /\b(admin|administrator|management|team|staff|worker|finance|worship|usher|secretary|coordinator|leader|leadership|media|sound|choir|department|committee|elder|deacon|volunteer)\b/.test(value))) return 'TEAM MANAGEMENT';
  return 'MEMBER';
}

function departmentLabel(value) {
  const direct = text(value, 100);
  if (!direct) return '';
  const key = direct.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (['admin', 'administrator', 'management', 'team', 'team management'].includes(key)) return 'Church administration';
  if (['member', 'membership'].includes(key)) return 'Membership';
  if (['pastor', 'pastoral'].includes(key)) return 'Pastoral ministry';
  return direct;
}

function publicRecord(card, member, state) {
  const photo = text((card && card.photoUrl) || (member && (member.photoUrl || member.photoURL)) || '', 1000);
  const photoIsSafe = /^(https:\/\/|\/)/i.test(photo);
  return {
    membershipId: normaliseId((card && card.membershipId) || (member && member.membershipId)),
    displayName: text((card && card.displayName) || (member && member.fullName) || '', 120),
    category: categoryLabel(card && card.category, member && member.category, member && member.membershipType, member && member.role),
    department: departmentLabel((card && card.department) || (member && (member.department || member.ministry))),
    branch: branchName((card && card.branch) || (member && member.branch)),
    organization: ORGANISATION,
    photoUrl: photoIsSafe && (!card || card.photoAllowed !== false) ? photo : '',
    photoAllowed: !card || card.photoAllowed !== false,
    membershipStatus: text((card && card.membershipStatus) || (member && member.status) || '', 40).toLowerCase(),
    status: state,
    issuedAt: state === 'not_issued' ? '' : (iso(card && (card.issuedAt || card.updatedAt)) || iso(member && member.approvedAt)),
    expiresAt: iso(card && (card.expiresAt || card.validUntil)),
    verifyUrl: SITE_URL + '/verify'
  };
}

function resolveState(card, member, now) {
  const cardStatus = String((card && card.status) || '').toLowerCase();
  const memberStatus = String((member && member.status) || '').toLowerCase();
  const expiry = dateValue(card && (card.expiresAt || card.validUntil));

  if (member && member._superseded) return 'revoked';
  if (cardStatus === 'revoked' || cardStatus === 'rejected' || memberStatus === 'rejected') return 'revoked';
  if (cardStatus === 'suspended' || memberStatus === 'suspended') return 'suspended';
  if (cardStatus === 'expired' || (expiry && expiry.getTime() < now.getTime())) return 'expired';
  if (cardStatus === 'pending' && !member) return 'pending';
  if (cardStatus === 'pending' || memberStatus === 'pending') return 'pending';
  if (cardStatus === 'approved') return 'active';
  if (member && !normaliseId(member.membershipId)) return 'not_issued';
  if (member) return memberStatus === 'approved' ? 'not_issued' : 'pending';
  return 'invalid';
}

function cardStatusFor(status) {
  const value = String(status || '').toLowerCase();
  if (['approved', 'pending', 'rejected', 'revoked', 'suspended', 'expired'].includes(value)) return value;
  return 'pending';
}

function extractUrlTarget(raw) {
  const trimmed = String(raw || '').trim();
  if (/^(https?:\/\/|\/verify\b)/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed, 'https://prayerdome.net');
      const ref = parsed.searchParams.get('ref');
      const id = parsed.searchParams.get('id');
      if (ref) return { raw: ref.trim(), isReference: true };
      if (id) return { raw: id.trim(), isReference: false };
    } catch (error) { /* keep original */ }
  }
  return null;
}

function createVerificationService(deps) {
  deps = deps || {};

  function getAdmin() {
    return deps.admin || defaultFirebaseAdmin();
  }

  function getDb() {
    return deps.db || getAdmin().firestore();
  }

  function makeTimestamp(date) {
    const admin = getAdmin();
    return admin.firestore && admin.firestore.Timestamp
      ? admin.firestore.Timestamp.fromDate(date)
      : date;
  }

  function serverTimestamp() {
    const admin = getAdmin();
    return admin.firestore && admin.firestore.FieldValue
      ? admin.firestore.FieldValue.serverTimestamp()
      : new Date();
  }

  async function verifyBearerToken(authHeader) {
    if (deps.verifyToken) return deps.verifyToken(authHeader);
    const header = String(authHeader || '');
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) throw new HttpError(401, 'unauthenticated', 'Sign in required.');
    try {
      return await getAdmin().auth().verifyIdToken(match[1].trim(), true);
    } catch (error) {
      throw new HttpError(401, 'unauthenticated', 'Your session has expired. Please sign in again.');
    }
  }

  async function readCard(db, membershipId) {
    if (!membershipId) return null;
    const snap = await db.collection('membershipVerification').doc(membershipId).get();
    return snap.exists ? snap.data() : null;
  }

  async function findMemberById(db, membershipId) {
    const snap = await db.collection('memberships').where('membershipId', '==', membershipId).limit(5).get();
    if (snap.empty) return null;
    const docs = snap.docs.map((doc) => Object.assign({ uid: doc.id }, doc.data()));
    return docs.find((entry) => !String(entry.uid || '').startsWith('temp_')) || docs[0];
  }

  async function memberForCard(db, card, membershipId) {
    const member = await findMemberById(db, membershipId);
    if (!card || !card.userId) return member;
    try {
      const snap = await db.collection('memberships').doc(String(card.userId)).get();
      if (!snap.exists) return member;
      const byUid = Object.assign({ uid: snap.id }, snap.data());
      if (normaliseId(byUid.membershipId) && normaliseId(byUid.membershipId) !== membershipId) {
        return Object.assign({}, member || byUid, { _superseded: true });
      }
      return byUid;
    } catch (error) {
      return member;
    }
  }

  async function readByToken(db, token) {
    const refSnap = await db.collection('membershipVerificationRefs').doc(token).get();
    if (!refSnap.exists) return { card: null, pointer: null };
    const pointer = refSnap.data() || {};
    const card = await readCard(db, normaliseId(pointer.membershipId));
    return { card: card || pointer, pointer };
  }

  async function resolveRequest(db, raw, isReference) {
    const value = text(raw, 180);
    if (isReference) {
      if (!validToken(value)) return { state: 'invalid', record: null };
      const found = await readByToken(db, value);
      if (!found.card) return { state: 'invalid', record: null };
      const id = normaliseId(found.card.membershipId || (found.pointer && found.pointer.membershipId));
      const member = id ? await memberForCard(db, found.card, id) : null;
      const state = resolveState(found.card, member, new Date());
      return { state, record: publicRecord(found.card, member, state) };
    }

    const id = normaliseId(value);
    if (!id || !validId(id)) return { state: 'invalid', record: null, input: id };
    const card = await readCard(db, id);
    const member = await memberForCard(db, card, id);
    if (!card && !member) return { state: 'invalid', record: null, input: id };
    const state = resolveState(card, member, new Date());
    return { state, record: publicRecord(card, member, state), input: id };
  }

  async function verifyMembership(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    let isReference = data.ref != null && data.ref !== '';
    let raw = isReference ? data.ref : (data.id || data.membershipId || '');
    const extracted = extractUrlTarget(raw);
    if (extracted) {
      raw = extracted.raw;
      isReference = extracted.isReference;
    }
    const trimmed = String(raw || '').trim();
    if (!text(trimmed, 180)) {
      return { state: 'invalid', record: null, checkedAt: new Date().toISOString() };
    }
    const db = getDb();
    try {
      if (!isReference && validToken(trimmed) && !/^PD[0-9]/i.test(trimmed)) {
        const found = await readByToken(db, trimmed);
        if (found.card) {
          const id = normaliseId(found.card.membershipId || (found.pointer && found.pointer.membershipId));
          const member = id ? await memberForCard(db, found.card, id) : null;
          const state = resolveState(found.card, member, new Date());
          return { state, record: publicRecord(found.card, member, state), checkedAt: new Date().toISOString() };
        }
      }
      const result = await resolveRequest(db, trimmed, isReference);
      return Object.assign(result, { checkedAt: new Date().toISOString() });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'unavailable', 'Verification records are temporarily unavailable.');
    }
  }

  async function ensureMyCard(authHeader) {
    const tokenUser = await verifyBearerToken(authHeader);
    const uid = tokenUser.uid;
    const db = getDb();
    const memberSnap = await db.collection('memberships').doc(uid).get();
    if (!memberSnap.exists) {
      throw new HttpError(404, 'not-found', 'No membership application was found for this account.');
    }
    const member = memberSnap.data() || {};
    const id = normaliseId(member.membershipId);
    if (!id || !validId(id)) {
      throw new HttpError(412, 'failed-precondition', 'Your membership number has not been assigned yet.');
    }
    if (String(member.status || '').toLowerCase() !== 'approved') {
      throw new HttpError(412, 'failed-precondition', 'Your membership must be approved before a card can be issued.');
    }

    const mainRef = db.collection('membershipVerification').doc(id);
    const existingSnap = await mainRef.get();
    const existing = existingSnap.exists ? existingSnap.data() : null;
    let token = existing && validToken(String(existing.verificationRef || ''))
      ? String(existing.verificationRef)
      : '';
    if (!token) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = crypto.randomBytes(12).toString('base64url');
        const clash = await db.collection('membershipVerificationRefs').doc(candidate).get();
        if (!clash.exists) { token = candidate; break; }
      }
      if (!token) {
        throw new HttpError(429, 'resource-exhausted', 'A secure verification code could not be generated. Please try again.');
      }
    }

    const preserved = existing && ['revoked', 'suspended', 'expired', 'rejected'].includes(String(existing.status || '').toLowerCase())
      ? String(existing.status).toLowerCase()
      : '';
    const targetStatus = preserved || cardStatusFor(member.status);

    if (existing && existing.verificationRef === token &&
        String(existing.status || '').toLowerCase() === targetStatus &&
        String(existing.membershipStatus || '').toLowerCase() === String(member.status || '').toLowerCase()) {
      const pointerSnap = await db.collection('membershipVerificationRefs').doc(token).get();
      const pointer = pointerSnap.exists ? pointerSnap.data() || {} : null;
      if (pointer && normaliseId(pointer.membershipId) === id) {
        const state = resolveState(existing, member, new Date());
        return { state, record: publicRecord(existing, member, state), verificationRef: token };
      }
    }

    let validity = 12;
    try {
      const settings = await db.collection('membershipCardSettings').doc('main').get();
      if (settings.exists) validity = Math.max(1, Number(settings.data().validityMonths) || 12);
    } catch (error) { /* default */ }

    const issued = dateValue(existing && existing.issuedAt) || dateValue(member.approvedAt) || new Date();
    const expires = dateValue(existing && (existing.expiresAt || existing.validUntil)) || addMonths(issued, validity);
    const record = {
      membershipId: id,
      userId: uid,
      displayName: text((existing && existing.displayName) || member.fullName || 'Prayer Dome member', 120),
      category: categoryLabel(existing && existing.category, member.category, member.membershipType, member.role),
      department: departmentLabel((existing && existing.department) || member.department || member.ministry),
      branch: branchName((existing && existing.branch) || member.branch),
      organization: ORGANISATION,
      photoUrl: text((existing && existing.photoUrl) || member.photoUrl || member.photoURL || '', 1000),
      photoAllowed: !existing || existing.photoAllowed !== false,
      membershipStatus: text(member.status || 'approved', 40).toLowerCase(),
      status: targetStatus === 'pending' ? 'pending' : targetStatus,
      verificationRef: token,
      issuedAt: makeTimestamp(issued),
      expiresAt: makeTimestamp(expires),
      updatedAt: serverTimestamp()
    };

    await mainRef.set(record, { merge: true });
    await db.collection('membershipVerificationRefs').doc(token).set(record, { merge: true });
    try {
      await db.collection('membershipVerificationHistory').add({
        membershipId: id,
        userId: uid,
        action: existing ? 'repaired' : 'issued',
        status: record.status,
        note: existing ? 'Existing approved member: verification projection completed.' : 'Issued automatically after approval.',
        at: serverTimestamp(),
        by: 'server:ensureMyCard'
      });
    } catch (error) { /* best effort audit */ }

    const state = resolveState(record, member, new Date());
    return { state, record: publicRecord(record, member, state), verificationRef: token };
  }

  async function reserveMembershipNumber(authHeader, payload) {
    const tokenUser = await verifyBearerToken(authHeader);
    const db = getDb();
    const requestedYear = Number(payload && payload.year);
    const year = Number.isInteger(requestedYear) && requestedYear >= 2020 && requestedYear <= 2100
      ? requestedYear
      : new Date().getFullYear();
    const prefix = 'PD' + year;
    const counterRef = db.collection('membershipCounters').doc(String(year));

    try {
      const membershipId = await db.runTransaction(async (transaction) => {
        const counterSnap = await transaction.get(counterRef);
        let sequence = counterSnap.exists ? Number(counterSnap.data().lastNumber) || 0 : 0;
        if (!sequence) {
          const lastSnap = await transaction.get(
            db.collection('memberships')
              .where('membershipId', '>=', prefix)
              .where('membershipId', '<', prefix + '\uf8ff')
              .orderBy('membershipId', 'desc')
              .limit(1)
          );
          if (!lastSnap.empty) {
            const parsed = parseInt(String(lastSnap.docs[0].data().membershipId || '').slice(prefix.length), 10);
            if (Number.isFinite(parsed)) sequence = parsed;
          }
        }
        let candidate = '';
        for (let attempt = 0; attempt < 100; attempt += 1) {
          sequence += 1;
          candidate = prefix + String(sequence).padStart(4, '0');
          const clash = await transaction.get(
            db.collection('memberships').where('membershipId', '==', candidate).limit(1)
          );
          if (clash.empty) break;
          candidate = '';
        }
        if (!candidate) {
          throw new HttpError(429, 'resource-exhausted', 'A unique membership number could not be reserved. Please try again.');
        }
        transaction.set(counterRef, {
          year,
          lastNumber: sequence,
          updatedAt: serverTimestamp()
        }, { merge: true });
        return candidate;
      });
      try {
        await db.collection('membershipNumberReservations').doc(membershipId).set({
          membershipId,
          reservedBy: tokenUser.uid,
          reservedAt: serverTimestamp()
        }, { merge: true });
      } catch (error) { /* best effort */ }
      return { membershipId };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'unavailable', 'A membership number could not be reserved right now. Please try again.');
    }
  }

  return {
    verifyMembership,
    ensureMyCard,
    reserveMembershipNumber,
    _resolveState: resolveState,
    _publicRecord: publicRecord,
    _resolveRequest: resolveRequest
  };
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function parseBody(req) {
  if (!req || req.body == null) return Promise.resolve({});
  if (typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string') {
    try { return Promise.resolve(JSON.parse(req.body || '{}')); } catch (e) { return Promise.resolve({}); }
  }
  return Promise.resolve({});
}

async function verificationHandler(req, res) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: 'Method not allowed' });
  }
  const service = createVerificationService();
  try {
    let payload = {};
    if (method === 'GET') {
      const q = (req && req.query) || {};
      payload = { action: q.action || 'verifyMembership', id: q.id || '', ref: q.ref || '' };
    } else {
      payload = await parseBody(req);
    }
    const action = String(payload.action || 'verifyMembership').trim();
    const authHeader = req && req.headers && (req.headers.authorization || req.headers.Authorization || '');

    if (action === 'ensureMyCard') {
      const result = await service.ensureMyCard(authHeader);
      return sendJson(res, 200, Object.assign({ ok: true }, result));
    }
    if (action === 'reserveMembershipNumber') {
      const result = await service.reserveMembershipNumber(authHeader, payload);
      return sendJson(res, 200, Object.assign({ ok: true }, result));
    }
    const result = await service.verifyMembership(payload);
    return sendJson(res, 200, Object.assign({ ok: true }, result));
  } catch (error) {
    const status = error && error.status ? error.status : 503;
    const code = error && error.code ? error.code : 'unavailable';
    const message = error && error.message ? error.message : 'Verification records are temporarily unavailable.';
    return sendJson(res, status, { ok: false, code, error: message });
  }
}

module.exports = {
  HttpError,
  createVerificationService,
  verificationHandler
};
