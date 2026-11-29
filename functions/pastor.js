'use strict';
/*
 * Cloud Functions module for Pastor Portal & Admin Management.
 * Self-contained within functions/ so Firebase CLI deploys cleanly.
 */

const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const crypto = require('crypto');

const { HttpsError } = functions.https;
const VALID_ROLES = new Set(['pastor', 'senior_pastor', 'country_supervisor', 'headquarters_leadership']);
const VALID_STATUSES = new Set(['pending_invitation', 'active', 'suspended', 'revoked']);
const ALLOWED_PERMISSIONS = [
  'manage_own_profile',
  'manage_church',
  'manage_congregation',
  'register_members',
  'manage_events',
  'submit_sermons',
  'submit_reports',
  'manage_pastoral_care',
  'communicate_hq',
  'view_analytics',
  'supervise_pastors'
];

function str(value, max) {
  const s = String(value == null ? '' : value).trim();
  return max ? s.slice(0, max) : s;
}

function sanitizePermissions(input) {
  const out = {};
  const src = input && typeof input === 'object' ? input : {};
  ALLOWED_PERMISSIONS.forEach((key) => {
    out[key] = src[key] === true;
  });
  return out;
}

async function isAdminUid(db, uid) {
  const [mSnap, uSnap] = await Promise.all([
    db.collection('memberships').doc(uid).get(),
    db.collection('users').doc(uid).get()
  ]);
  const mRole = mSnap.exists ? (mSnap.data() || {}).role : '';
  const uRole = uSnap.exists ? (uSnap.data() || {}).role : '';
  return mRole === 'admin' || uRole === 'admin';
}

exports.pastorAction = functions.https.onCall(async (data, context) => {
  if (!context.auth || !context.auth.uid) {
    throw new HttpsError('unauthenticated', 'Sign in required.');
  }
  const db = admin.firestore();
  const uid = context.auth.uid;
  const email = (context.auth.token && context.auth.token.email) || '';
  const body = data && typeof data === 'object' ? data : {};
  const action = str(body.action, 80);
  const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};

  const [adminFlag, pastorSnap] = await Promise.all([
    isAdminUid(db, uid),
    db.collection('pastorAccounts').doc(uid).get()
  ]);
  const pastor = pastorSnap.exists ? Object.assign({ uid: pastorSnap.id }, pastorSnap.data()) : null;

  if (action === 'portal.me') {
    if (!pastor || pastor.status !== 'active') {
      return { ok: true, authorized: false, status: pastor ? pastor.status : 'none', isAdmin: adminFlag };
    }
    await db.collection('pastorAccounts').doc(uid).set({
      lastLoginAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return { ok: true, authorized: true, status: 'active', account: pastor, isAdmin: adminFlag };
  }

  if (action === 'invitation.accept') {
    const inviteId = str(payload.inviteId, 128);
    const token = str(payload.token, 128);
    if (!inviteId || !token) throw new HttpsError('invalid-argument', 'Invitation ID and token are required.');
    const invRef = db.collection('pastorInvitations').doc(inviteId);
    const invSnap = await invRef.get();
    if (!invSnap.exists) throw new HttpsError('not-found', 'Invitation not found.');
    const inv = invSnap.data() || {};
    if (inv.status !== 'pending') throw new HttpsError('failed-precondition', 'Invitation is no longer pending.');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    if (inv.tokenHash && inv.tokenHash !== hash) {
      throw new HttpsError('permission-denied', 'Invalid activation token.');
    }
    if (inv.emailLower && email && inv.emailLower !== email.toLowerCase()) {
      throw new HttpsError('permission-denied', 'This invitation belongs to a different email address.');
    }
    const role = VALID_ROLES.has(inv.role) ? inv.role : 'pastor';
    await db.collection('pastorAccounts').doc(uid).set({
      uid,
      email,
      displayName: str(inv.fullName || email, 120),
      phone: str(inv.phone, 40),
      teamMemberId: str(inv.teamMemberId, 128),
      position: str(inv.position || 'Pastor', 100),
      title: str(inv.position || 'Pastor', 100),
      role,
      department: str(inv.department || 'Pastoral Ministry', 80),
      country: str(inv.country, 80),
      district: str(inv.district, 80),
      churchLocationId: str(inv.churchLocationId, 120),
      churchLocationName: str(inv.churchLocationName, 120),
      status: 'active',
      permissions: sanitizePermissions(inv.permissions),
      grantedBy: str(inv.invitedBy, 128),
      grantedAt: admin.firestore.FieldValue.serverTimestamp(),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    await invRef.set({
      status: 'accepted',
      acceptedByUid: uid,
      acceptedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return { ok: true, status: 'active' };
  }

  if (action === 'admin.setStatus') {
    if (!adminFlag) throw new HttpsError('permission-denied', 'Administrator authorisation required.');
    const targetUid = str(payload.uid, 128);
    const nextStatus = str(payload.status, 40);
    if (!targetUid || !VALID_STATUSES.has(nextStatus)) {
      throw new HttpsError('invalid-argument', 'Valid target UID and status required.');
    }
    await db.collection('pastorAccounts').doc(targetUid).set({
      status: nextStatus,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return { ok: true, status: nextStatus };
  }

  throw new HttpsError('invalid-argument', 'Unsupported pastor action.');
});
