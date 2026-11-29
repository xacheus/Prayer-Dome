'use strict';
/*
 * Server-side Pastor Portal & Admin Management service.
 *
 * Runs as:
 *   • Vercel consolidated endpoint: /api/pastor -> /api/system?op=pastor
 *   • Firebase Cloud Function callable / HTTP endpoint: functions/pastor.js
 *
 * Every request is authenticated with a verified Firebase ID token and checked
 * independently against Firestore (`memberships/{uid}`, `users/{uid}`, and
 * `pastorAccounts/{uid}`). Frontend flags or query parameters are never trusted
 * for access control or privilege assignment.
 */

const crypto = require('crypto');
const PDPastor = require('../assets/pd-pastor-model');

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

function str(value, max) {
  const s = String(value == null ? '' : value).trim();
  return max ? s.slice(0, max) : s;
}

function tokenHash(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

function createPastorService(deps) {
  deps = deps || {};

  function getAdmin() {
    return deps.admin || defaultFirebaseAdmin();
  }

  function getDb() {
    return deps.db || getAdmin().firestore();
  }

  function serverNow() {
    if (deps.now) return deps.now();
    const admin = getAdmin();
    return admin.firestore && admin.firestore.FieldValue
      ? admin.firestore.FieldValue.serverTimestamp()
      : new Date().toISOString();
  }

  async function verifyBearerToken(authHeader) {
    if (deps.verifyToken) return deps.verifyToken(authHeader);
    const header = String(authHeader || '');
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) throw new HttpError(401, 'unauthenticated', 'Sign in required.');
    try {
      return await getAdmin().auth().verifyIdToken(match[1].trim());
    } catch (e) {
      throw new HttpError(401, 'unauthenticated', 'Invalid or expired authentication session.');
    }
  }

  async function isAdminUid(db, uid) {
    if (!uid) return false;
    const [mSnap, uSnap] = await Promise.all([
      db.collection('memberships').doc(uid).get(),
      db.collection('users').doc(uid).get()
    ]);
    const mRole = mSnap.exists ? (mSnap.data() || {}).role : '';
    const uRole = uSnap.exists ? (uSnap.data() || {}).role : '';
    return mRole === 'admin' || uRole === 'admin';
  }

  async function getPastorAccount(db, uid) {
    if (!uid) return null;
    const snap = await db.collection('pastorAccounts').doc(uid).get();
    if (!snap.exists) return null;
    return PDPastor.normalizeAccount(snap.data(), snap.id);
  }

  async function getWorkflowSettings(db) {
    const snap = await db.collection('settings').doc('pastorWorkflow').get();
    if (!snap.exists) return PDPastor.DEFAULT_WORKFLOW;
    const data = snap.data() || {};
    return {
      requireApprovalFor: Object.assign({}, PDPastor.DEFAULT_WORKFLOW.requireApprovalFor, data.requireApprovalFor || {}),
      directPublishUids: Array.isArray(data.directPublishUids) ? data.directPublishUids : []
    };
  }

  async function writeAuditLog(db, entry) {
    await db.collection('pastorActivityLogs').add({
      actorUid: str(entry.actorUid, 128),
      actorEmail: str(entry.actorEmail, 254),
      actorName: str(entry.actorName, 120),
      actorRole: str(entry.actorRole, 60),
      targetUid: str(entry.targetUid, 128),
      targetName: str(entry.targetName, 120),
      action: str(entry.action, 80),
      module: str(entry.module, 60),
      details: str(entry.details, 600),
      churchLocationId: str(entry.churchLocationId, 120),
      country: str(entry.country, 80),
      timestamp: serverNow()
    });
  }

  function requireAdmin(ctx) {
    if (!ctx.isAdmin) {
      throw new HttpError(403, 'permission-denied', 'Administrator authorisation is required.');
    }
  }

  function requireActivePastor(ctx, permissionKey) {
    if (!ctx.pastor || !PDPastor.isActivePastor(ctx.pastor)) {
      throw new HttpError(403, 'permission-denied', 'An active, administrator-authorised pastor account is required.');
    }
    if (permissionKey && !PDPastor.hasPermission(ctx.pastor, permissionKey)) {
      throw new HttpError(403, 'permission-denied', `Missing required pastor permission: ${permissionKey}.`);
    }
  }

  async function buildContext(authHeader) {
    const decoded = await verifyBearerToken(authHeader);
    const db = getDb();
    const uid = decoded.uid;
    const [adminFlag, pastor] = await Promise.all([
      isAdminUid(db, uid),
      getPastorAccount(db, uid)
    ]);
    return {
      db,
      uid,
      email: decoded.email || '',
      token: decoded,
      isAdmin: adminFlag,
      pastor
    };
  }

  async function executeAction(action, payload, authHeader) {
    payload = payload && typeof payload === 'object' ? payload : {};
    const ctx = await buildContext(authHeader);
    const { db, uid } = ctx;

    // 1. Session verification for current user
    if (action === 'portal.me') {
      const workflow = await getWorkflowSettings(db);
      if (!ctx.pastor || !PDPastor.isActivePastor(ctx.pastor)) {
        return {
          ok: true,
          authorized: false,
          status: ctx.pastor ? ctx.pastor.status : 'none',
          account: ctx.pastor ? { status: ctx.pastor.status, displayName: ctx.pastor.displayName } : null,
          isAdmin: ctx.isAdmin
        };
      }
      await db.collection('pastorAccounts').doc(uid).set({
        lastLoginAt: serverNow(),
        updatedAt: serverNow()
      }, { merge: true });
      let teamProfile = null;
      if (ctx.pastor.teamMemberId) {
        const tmSnap = await db.collection('teamMembers').doc(ctx.pastor.teamMemberId).get();
        if (tmSnap.exists) teamProfile = Object.assign({ id: tmSnap.id }, tmSnap.data());
      }
      return {
        ok: true,
        authorized: true,
        status: 'active',
        account: ctx.pastor,
        teamProfile,
        workflowSettings: workflow,
        isAdmin: ctx.isAdmin
      };
    }

    // 2. Secure Invitation Acceptance (must match authenticated user's email & valid pending invite)
    if (action === 'invitation.accept') {
      const inviteId = str(payload.inviteId, 128);
      const token = str(payload.token, 128);
      if (!inviteId || !token) throw new HttpError(400, 'invalid-argument', 'Invitation ID and token are required.');
      const invRef = db.collection('pastorInvitations').doc(inviteId);
      const invSnap = await invRef.get();
      if (!invSnap.exists) throw new HttpError(404, 'not-found', 'Invitation not found.');
      const inv = invSnap.data() || {};
      if (inv.status !== 'pending') throw new HttpError(400, 'failed-precondition', 'This invitation is no longer active.');
      if (inv.tokenHash && inv.tokenHash !== tokenHash(token)) {
        throw new HttpError(403, 'permission-denied', 'Invalid invitation activation token.');
      }
      if (inv.emailLower && ctx.email && inv.emailLower !== ctx.email.toLowerCase()) {
        throw new HttpError(403, 'permission-denied', 'This invitation was issued for a different email address.');
      }
      const existingPastor = await getPastorAccount(db, uid);
      if (existingPastor && existingPastor.status === 'active') {
        throw new HttpError(409, 'already-exists', 'This user already has an active Pastor Portal account.');
      }
      const role = PDPastor.ROLES[inv.role] ? inv.role : 'pastor';
      const permissions = PDPastor.sanitizePermissions(inv.permissions, role);
      const userSnap = await db.collection('users').doc(uid).get();
      const userData = userSnap.exists ? (userSnap.data() || {}) : {};
      const displayName = str(inv.fullName || userData.fullName || ctx.email, 120);
      let teamMemberId = str(inv.teamMemberId, 128);
      let teamSlug = PDPastor.slugOf(displayName);
      if (!teamMemberId) {
        const tmRef = db.collection('teamMembers').doc();
        teamMemberId = tmRef.id;
        await tmRef.set({
          schemaVersion: 2,
          name: displayName,
          slug: teamSlug,
          title: str(inv.position || 'Pastor', 100),
          role: PDPastor.ROLES[role].label,
          department: str(inv.department || 'Pastoral Ministry', 80),
          category: String(inv.country || '').toLowerCase().includes('zambia') ? 'zambia' : 'eswatini',
          country: str(inv.country, 80),
          churchLocationId: str(inv.churchLocationId, 120),
          churchLocationName: str(inv.churchLocationName, 120),
          pastorUid: uid,
          description: '',
          responsibilities: '',
          status: 'active',
          published: true,
          priority: 50,
          order: 50,
          emailPublic: false,
          publicEmail: '',
          archived: false,
          deceased: false,
          createdAt: serverNow(),
          updatedAt: serverNow()
        });
      }
      const accountDoc = {
        uid,
        email: str(ctx.email || inv.email, 254),
        displayName,
        phone: str(inv.phone || userData.phone, 40),
        photoUrl: str(userData.photoURL || '', 500),
        teamMemberId,
        teamSlug,
        position: str(inv.position || 'Pastor', 100),
        title: str(inv.position || 'Pastor', 100),
        role,
        department: str(inv.department || 'Pastoral Ministry', 80),
        country: str(inv.country, 80),
        district: str(inv.district, 80),
        churchLocationId: str(inv.churchLocationId, 120),
        churchLocationName: str(inv.churchLocationName, 120),
        status: 'active',
        permissions,
        grantedBy: str(inv.invitedBy || '', 128),
        grantedAt: serverNow(),
        createdAt: serverNow(),
        updatedAt: serverNow()
      };
      await db.collection('pastorAccounts').doc(uid).set(accountDoc);
      await invRef.set({ status: 'accepted', acceptedByUid: uid, acceptedAt: serverNow() }, { merge: true });
      await writeAuditLog(db, {
        actorUid: uid,
        actorEmail: ctx.email,
        actorName: displayName,
        actorRole: 'pastor',
        targetUid: uid,
        targetName: displayName,
        action: 'invitation_accepted',
        module: 'invitations',
        details: `Accepted pastor invitation (${inviteId})`,
        churchLocationId: accountDoc.churchLocationId,
        country: accountDoc.country
      });
      return { ok: true, account: PDPastor.normalizeAccount(accountDoc, uid) };
    }

    // 3. Admin-only operations
    if (action === 'admin.grantAccess') {
      requireAdmin(ctx);
      const check = PDPastor.validateGrantPayload(payload);
      if (!check.ok) throw new HttpError(400, 'invalid-argument', check.errors[0]);
      const targetUid = str(payload.uid, 128);
      const existingSnap = await db.collection('pastorAccounts').doc(targetUid).get();
      if (existingSnap.exists && (existingSnap.data() || {}).status === 'active' && !payload.allowUpdate) {
        throw new HttpError(409, 'already-exists', 'This user already has an active Pastor Portal account.');
      }
      const teamMemberId = str(payload.teamMemberId, 128);
      if (teamMemberId) {
        const clashSnap = await db.collection('pastorAccounts').where('teamMemberId', '==', teamMemberId).get();
        let clash = false;
        clashSnap.forEach((d) => {
          if (d.id !== targetUid && (d.data() || {}).status !== 'revoked') clash = true;
        });
        if (clash) {
          throw new HttpError(409, 'already-exists', 'This Team Management profile is already linked to another pastor account.');
        }
      }
      const role = PDPastor.ROLES[payload.role] ? payload.role : 'pastor';
      const permissions = PDPastor.sanitizePermissions(payload.permissions, role);
      const displayName = str(payload.displayName, 120);
      const teamSlug = str(payload.teamSlug, 120) || PDPastor.slugOf(displayName);
      const docData = {
        uid: targetUid,
        email: str(payload.email, 254),
        displayName,
        phone: str(payload.phone, 40),
        photoUrl: str(payload.photoUrl, 500),
        teamMemberId,
        teamSlug,
        position: str(payload.position, 100),
        title: str(payload.title || payload.position, 100),
        role,
        hierarchyLevel: PDPastor.ROLES[role].hierarchyLevel,
        department: str(payload.department || 'Pastoral Ministry', 80),
        country: str(payload.country, 80),
        district: str(payload.district, 80),
        churchLocationId: str(payload.churchLocationId, 120),
        churchLocationName: str(payload.churchLocationName, 120),
        responsibilities: str(payload.responsibilities, 600),
        dateJoined: str(payload.dateJoined, 40),
        status: 'active',
        permissions,
        supervisedPastorUids: Array.isArray(payload.supervisedPastorUids) ? payload.supervisedPastorUids : [],
        supervisedCountries: Array.isArray(payload.supervisedCountries) ? payload.supervisedCountries : [],
        supervisedDistricts: Array.isArray(payload.supervisedDistricts) ? payload.supervisedDistricts : [],
        grantedBy: uid,
        grantedAt: serverNow(),
        updatedAt: serverNow()
      };
      if (!existingSnap.exists) docData.createdAt = serverNow();
      await db.collection('pastorAccounts').doc(targetUid).set(docData, { merge: true });
      await writeAuditLog(db, {
        actorUid: uid,
        actorEmail: ctx.email,
        actorName: 'Administrator',
        actorRole: 'admin',
        targetUid,
        targetName: displayName,
        action: 'grant_pastor_access',
        module: 'pastor_accounts',
        details: `Granted Pastor Portal access (${role}) at ${docData.churchLocationName || docData.country}`,
        churchLocationId: docData.churchLocationId,
        country: docData.country
      });
      return { ok: true, account: PDPastor.normalizeAccount(docData, targetUid) };
    }

    if (action === 'admin.setStatus') {
      requireAdmin(ctx);
      const targetUid = str(payload.uid, 128);
      const nextStatus = str(payload.status, 40);
      if (!targetUid || !PDPastor.ACCOUNT_STATUSES[nextStatus]) {
        throw new HttpError(400, 'invalid-argument', 'Valid target UID and status are required.');
      }
      const ref = db.collection('pastorAccounts').doc(targetUid);
      const snap = await ref.get();
      if (!snap.exists) throw new HttpError(404, 'not-found', 'Pastor account not found.');
      const cur = snap.data() || {};
      const patch = { status: nextStatus, updatedAt: serverNow() };
      if (nextStatus === 'suspended') {
        patch.suspendedAt = serverNow();
        patch.suspendedReason = str(payload.reason, 300);
      } else if (nextStatus === 'revoked') {
        patch.revokedAt = serverNow();
        patch.revokedReason = str(payload.reason, 300);
      } else if (nextStatus === 'active') {
        patch.restoredAt = serverNow();
        patch.suspendedReason = '';
      }
      // NOTE: Suspending or revoking NEVER deletes users/{uid}, memberships/{uid},
      // teamMembers/{teamMemberId}, pastorCongregations, or ministryReports.
      await ref.set(patch, { merge: true });
      await writeAuditLog(db, {
        actorUid: uid,
        actorEmail: ctx.email,
        actorName: 'Administrator',
        actorRole: 'admin',
        targetUid,
        targetName: cur.displayName || cur.email || targetUid,
        action: `status_${nextStatus}`,
        module: 'pastor_accounts',
        details: `Changed pastor status from ${cur.status} to ${nextStatus}${payload.reason ? ': ' + str(payload.reason, 200) : ''}`,
        churchLocationId: cur.churchLocationId || '',
        country: cur.country || ''
      });
      return { ok: true, status: nextStatus };
    }

    if (action === 'admin.createInvitation') {
      requireAdmin(ctx);
      const email = str(payload.email, 254);
      const fullName = str(payload.fullName, 120);
      if (!email || !fullName) throw new HttpError(400, 'invalid-argument', 'Name and email are required for a pastor invitation.');
      const role = PDPastor.ROLES[payload.role] ? payload.role : 'pastor';
      const rawToken = crypto.randomBytes(18).toString('base64url');
      const ref = db.collection('pastorInvitations').doc();
      const invDoc = {
        email,
        emailLower: email.toLowerCase(),
        fullName,
        phone: str(payload.phone, 40),
        position: str(payload.position || 'Pastor', 100),
        role,
        department: str(payload.department || 'Pastoral Ministry', 80),
        country: str(payload.country, 80),
        district: str(payload.district, 80),
        churchLocationId: str(payload.churchLocationId, 120),
        churchLocationName: str(payload.churchLocationName, 120),
        teamMemberId: str(payload.teamMemberId, 128),
        permissions: PDPastor.sanitizePermissions(payload.permissions, role),
        tokenHash: tokenHash(rawToken),
        status: 'pending',
        invitedBy: uid,
        invitedByEmail: ctx.email,
        createdAt: serverNow(),
        expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString()
      };
      await ref.set(invDoc);
      await writeAuditLog(db, {
        actorUid: uid,
        actorEmail: ctx.email,
        actorName: 'Administrator',
        actorRole: 'admin',
        targetName: fullName,
        action: 'create_invitation',
        module: 'pastor_invitations',
        details: `Issued pastor invitation to ${email} (${role})`,
        churchLocationId: invDoc.churchLocationId,
        country: invDoc.country
      });
      return {
        ok: true,
        inviteId: ref.id,
        activationPath: `/account?invite=${encodeURIComponent(ref.id)}&token=${encodeURIComponent(rawToken)}`
      };
    }

    // 4. Pastor Portal scoped actions (strictly verified on server!)
    if (action === 'portal.congregation.list') {
      requireActivePastor(ctx);
      if (!PDPastor.hasPermission(ctx.pastor, 'manage_congregation') &&
          !PDPastor.hasPermission(ctx.pastor, 'register_members') &&
          !PDPastor.hasPermission(ctx.pastor, 'view_analytics')) {
        throw new HttpError(403, 'permission-denied', 'You do not have permission to view congregation records.');
      }
      const requestedChurch = str(payload.churchLocationId, 120) || ctx.pastor.churchLocationId;
      if (requestedChurch !== ctx.pastor.churchLocationId) {
        throw new HttpError(403, 'permission-denied', 'Access denied: you can only access records for your assigned congregation.');
      }
      const snap = await db.collection('pastorCongregations').where('churchLocationId', '==', ctx.pastor.churchLocationId).get();
      const items = [];
      snap.forEach((d) => items.push(Object.assign({ id: d.id }, d.data())));
      return { ok: true, items };
    }

    if (action === 'portal.congregation.save') {
      requireActivePastor(ctx);
      const canManage = PDPastor.hasPermission(ctx.pastor, 'manage_congregation');
      const canRegister = PDPastor.hasPermission(ctx.pastor, 'register_members');
      if (!canManage && !canRegister) {
        throw new HttpError(403, 'permission-denied', 'Missing permission to register or manage congregation members.');
      }
      const check = PDPastor.validateCongregationPayload(payload);
      if (!check.ok) throw new HttpError(400, 'invalid-argument', check.errors[0]);
      if (payload.churchLocationId && payload.churchLocationId !== ctx.pastor.churchLocationId) {
        throw new HttpError(403, 'permission-denied', 'Access denied: cannot modify another church congregation.');
      }
      const docId = str(payload.id, 128);
      const data = {
        churchLocationId: ctx.pastor.churchLocationId,
        churchLocationName: ctx.pastor.churchLocationName,
        country: ctx.pastor.country,
        district: ctx.pastor.district,
        pastorUid: uid,
        fullName: str(payload.fullName, 120),
        phone: str(payload.phone, 40),
        email: str(payload.email, 254),
        address: str(payload.address, 200),
        gender: str(payload.gender, 20),
        recordType: str(payload.recordType || 'member', 20),
        status: str(payload.status || 'pending_approval', 40),
        followUpStatus: str(payload.followUpStatus || 'new', 40),
        followUpNotes: str(payload.followUpNotes, 600),
        notes: str(payload.notes, 600),
        updatedAt: serverNow()
      };
      if (docId) {
        if (!canManage) throw new HttpError(403, 'permission-denied', 'Missing manage_congregation permission.');
        const existing = await db.collection('pastorCongregations').doc(docId).get();
        if (!existing.exists) throw new HttpError(404, 'not-found', 'Member record not found.');
        if ((existing.data() || {}).churchLocationId !== ctx.pastor.churchLocationId) {
          throw new HttpError(403, 'permission-denied', 'Access denied: record belongs to another congregation.');
        }
        await db.collection('pastorCongregations').doc(docId).set(data, { merge: true });
        return { ok: true, id: docId };
      }
      data.createdBy = uid;
      data.createdAt = serverNow();
      const created = await db.collection('pastorCongregations').add(data);
      return { ok: true, id: created.id };
    }

    if (action === 'portal.care.list') {
      requireActivePastor(ctx, 'manage_pastoral_care');
      const requestedChurch = str(payload.churchLocationId, 120) || ctx.pastor.churchLocationId;
      if (requestedChurch !== ctx.pastor.churchLocationId) {
        throw new HttpError(403, 'permission-denied', 'Access denied: cannot read another church pastoral care records.');
      }
      const snap = await db.collection('pastoralCareRecords')
        .where('pastorUid', '==', uid)
        .where('churchLocationId', '==', ctx.pastor.churchLocationId)
        .get();
      const items = [];
      snap.forEach((d) => items.push(Object.assign({ id: d.id }, d.data())));
      return { ok: true, items };
    }

    if (action === 'portal.reports.save') {
      requireActivePastor(ctx, 'submit_reports');
      const check = PDPastor.validateReportPayload(payload);
      if (!check.ok) throw new HttpError(400, 'invalid-argument', check.errors[0]);
      const status = str(payload.status || 'submitted', 40);
      const reportData = {
        pastorUid: uid,
        pastorName: ctx.pastor.displayName,
        teamMemberId: ctx.pastor.teamMemberId,
        churchLocationId: ctx.pastor.churchLocationId,
        churchLocationName: ctx.pastor.churchLocationName,
        country: ctx.pastor.country,
        district: ctx.pastor.district,
        reportType: str(payload.reportType || 'weekly', 20),
        periodStart: str(payload.periodStart, 20),
        periodEnd: str(payload.periodEnd, 20),
        periodLabel: str(payload.periodLabel, 100),
        attendance: Number(payload.attendance) || 0,
        newMembers: Number(payload.newMembers) || 0,
        newVisitors: Number(payload.newVisitors) || 0,
        prayerMeetings: Number(payload.prayerMeetings) || 0,
        evangelismActivities: str(payload.evangelismActivities, 1000),
        outreachProgrammes: str(payload.outreachProgrammes, 1000),
        achievements: str(payload.achievements, 1000),
        challenges: str(payload.challenges, 1000),
        assistanceNeeded: payload.assistanceNeeded === true,
        updates: str(payload.updates, 1000),
        status,
        submittedAt: status === 'submitted' ? serverNow() : null,
        updatedAt: serverNow()
      };
      const reportId = str(payload.id, 128);
      if (reportId) {
        const ref = db.collection('ministryReports').doc(reportId);
        const cur = await ref.get();
        if (!cur.exists) throw new HttpError(404, 'not-found', 'Report not found.');
        const curData = cur.data() || {};
        if (curData.pastorUid !== uid) throw new HttpError(403, 'permission-denied', 'Cannot edit another pastor report.');
        if (!['draft', 'returned_for_revision'].includes(curData.status)) {
          throw new HttpError(400, 'failed-precondition', 'Only draft or returned reports can be edited.');
        }
        await ref.set(reportData, { merge: true });
        return { ok: true, id: reportId };
      }
      reportData.createdAt = serverNow();
      const created = await db.collection('ministryReports').add(reportData);
      await writeAuditLog(db, {
        actorUid: uid,
        actorEmail: ctx.email,
        actorName: ctx.pastor.displayName,
        actorRole: ctx.pastor.role,
        targetUid: uid,
        targetName: ctx.pastor.displayName,
        action: status === 'submitted' ? 'report_submitted' : 'report_drafted',
        module: 'ministry_reports',
        details: `${reportData.reportType} ministry report (${reportData.periodLabel})`,
        churchLocationId: ctx.pastor.churchLocationId,
        country: ctx.pastor.country
      });
      return { ok: true, id: created.id };
    }

    throw new HttpError(400, 'invalid-argument', 'Unsupported pastor action.');
  }

  async function readJsonBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    if (typeof req.body === 'string') {
      try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; }
    }
    return new Promise((resolve) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        try { resolve(JSON.parse(raw || '{}')); } catch (e) { resolve({}); }
      });
    });
  }

  async function pastorHandler(req, res) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'POST') {
      res.statusCode = 405;
      return res.end(JSON.stringify({ ok: false, error: { code: 'method-not-allowed', message: 'Use POST.' } }));
    }
    try {
      const body = await readJsonBody(req);
      const action = str(body.action, 80);
      const result = await executeAction(action, body.payload || {}, req.headers && req.headers.authorization);
      res.statusCode = 200;
      return res.end(JSON.stringify(result));
    } catch (error) {
      const status = (error && error.status) || 500;
      const code = (error && error.code) || 'internal';
      const message = (error && error.message) || 'Internal error.';
      res.statusCode = status;
      return res.end(JSON.stringify({ ok: false, error: { code, message } }));
    }
  }

  return {
    HttpError,
    executeAction,
    pastorHandler
  };
}

const defaultService = createPastorService();

module.exports = {
  HttpError,
  createPastorService,
  executeAction: defaultService.executeAction,
  pastorHandler: defaultService.pastorHandler
};
