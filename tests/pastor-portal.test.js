'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PDPastor = require('../assets/pd-pastor-model');
const { createPastorService } = require('../lib/pastor-server');

function makeFakeFirestore(initial = {}) {
  const store = new Map();
  let seq = 1;
  for (const [col, docs] of Object.entries(initial)) {
    const m = new Map();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, Object.assign({}, data));
    }
    store.set(col, m);
  }
  function getCol(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }
  function snap(id, data) {
    return {
      id,
      exists: data !== undefined && data !== null,
      data: () => (data ? Object.assign({}, data) : undefined)
    };
  }
  function queryBuilder(colName, filters = []) {
    return {
      where(field, op, val) {
        return queryBuilder(colName, filters.concat([{ field, op, val }]));
      },
      async get() {
        const col = getCol(colName);
        const docs = [];
        for (const [id, data] of col.entries()) {
          let ok = true;
          for (const f of filters) {
            if (f.op === '==' && data[f.field] !== f.val) ok = false;
          }
          if (ok) docs.push(snap(id, data));
        }
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
          forEach(fn) { docs.forEach(fn); }
        };
      }
    };
  }
  return {
    _store: store,
    collection(name) {
      return {
        doc(id) {
          const docId = id || `auto_${seq++}`;
          return {
            id: docId,
            async get() {
              const col = getCol(name);
              return snap(docId, col.get(docId));
            },
            async set(data, opts = {}) {
              const col = getCol(name);
              if (opts.merge && col.has(docId)) {
                col.set(docId, Object.assign({}, col.get(docId), data));
              } else {
                col.set(docId, Object.assign({}, data));
              }
            }
          };
        },
        async add(data) {
          const docId = `auto_${seq++}`;
          getCol(name).set(docId, Object.assign({}, data));
          return { id: docId };
        },
        where(field, op, val) {
          return queryBuilder(name, [{ field, op, val }]);
        }
      };
    }
  };
}

function makeService(db, tokens) {
  return createPastorService({
    db,
    now: () => '2026-11-29T12:00:00.000Z',
    verifyToken: async (authHeader) => {
      const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
      if (!tokens[token]) {
        const err = new Error('Unauthorized');
        err.status = 401;
        err.code = 'unauthenticated';
        throw err;
      }
      return tokens[token];
    }
  });
}

test('Model: forbids financial/admin permissions and supports global countries', () => {
  assert.equal(PDPastor.slugOf('Pastor Rabson Nkhata'), 'rabson-nkhata');
  const sanitized = PDPastor.sanitizePermissions({
    manage_own_profile: true,
    financial_admin: true,
    payment_verification: true,
    withdrawals: true,
    wallet_management: true,
    system_settings: true,
    admin_accounts: true
  }, 'pastor');
  assert.equal(sanitized.manage_own_profile, true);
  assert.equal(sanitized.financial_admin, undefined);

  const acc = PDPastor.normalizeAccount({
    uid: 'u1',
    displayName: 'Pastor Daniel Mensah',
    country: 'Ghana',
    district: 'Accra Central',
    churchLocationId: 'gh-accra',
    churchLocationName: 'Prayer Dome — Accra',
    status: 'active',
    permissions: Object.assign({ financial_admin: true, admin_accounts: true }, sanitized)
  });
  assert.equal(acc.country, 'Ghana');
  assert.equal(PDPastor.hasPermission(acc, 'manage_own_profile'), true);
  assert.equal(PDPastor.hasPermission(acc, 'financial_admin'), false);
  assert.equal(PDPastor.hasPermission(acc, 'payment_verification'), false);
  assert.equal(PDPastor.hasPermission(acc, 'withdrawals'), false);
  assert.equal(PDPastor.hasPermission(acc, 'wallet_management'), false);
  assert.equal(PDPastor.hasPermission(acc, 'system_settings'), false);
  assert.equal(PDPastor.hasPermission(acc, 'admin_accounts'), false);
});

test('Tests 1-9: End-to-end RBAC, grant, isolation, suspend, restore, revoke, and escalation protection', async () => {
  const db = makeFakeFirestore({
    memberships: {
      admin1: { role: 'admin' },
      member1: { role: 'member' },
      pastorA: { role: 'member' },
      pastorB: { role: 'member' }
    },
    users: {
      admin1: { fullName: 'Headquarters Admin', email: 'admin@prayerdome.net', role: 'admin' },
      member1: { fullName: 'Ordinary Member', email: 'member@prayerdome.net', role: 'member' },
      pastorA: { fullName: 'Pastor Rabson Nkhata', email: 'rabson@prayerdome.net', phone: '+2609700001' },
      pastorB: { fullName: 'Pastor Thabo Dlamini', email: 'thabo@prayerdome.net', phone: '+2687600002' }
    },
    teamMembers: {
      tm_rabson: { name: 'Pastor Rabson Nkhata', title: 'Branch Pastor', slug: 'rabson-nkhata', published: true }
    },
    pastorCongregations: {
      cong_b1: { churchLocationId: 'church_b', pastorUid: 'pastorB', fullName: 'Member in Church B' }
    },
    pastoralCareRecords: {
      care_b1: { churchLocationId: 'church_b', pastorUid: 'pastorB', subjectName: 'Private Care B' }
    }
  });

  const svc = makeService(db, {
    admin_tok: { uid: 'admin1', email: 'admin@prayerdome.net' },
    member_tok: { uid: 'member1', email: 'member@prayerdome.net' },
    pastorA_tok: { uid: 'pastorA', email: 'rabson@prayerdome.net' },
    pastorB_tok: { uid: 'pastorB', email: 'thabo@prayerdome.net' }
  });

  // Test 1: Normal user gets authorized=false and cannot list congregation
  const memberMe = await svc.executeAction('portal.me', {}, 'Bearer member_tok');
  assert.equal(memberMe.authorized, false);
  await assert.rejects(
    svc.executeAction('portal.congregation.list', {}, 'Bearer member_tok'),
    (e) => e.status === 403
  );

  // Test 9: Ordinary member cannot grant themselves pastor access
  await assert.rejects(
    svc.executeAction('admin.grantAccess', {
      uid: 'member1', position: 'Pastor', country: 'Zambia', churchLocationId: 'church_a'
    }, 'Bearer member_tok'),
    (e) => e.status === 403
  );

  // Test 2: Admin grants Pastor Portal access to Pastor A linked to Team Management record
  const grantA = await svc.executeAction('admin.grantAccess', {
    uid: 'pastorA',
    email: 'rabson@prayerdome.net',
    displayName: 'Pastor Rabson Nkhata',
    teamMemberId: 'tm_rabson',
    position: 'Branch Pastor',
    role: 'pastor',
    country: 'Zambia',
    district: 'Muchinga Province',
    churchLocationId: 'church_a',
    churchLocationName: 'Prayer Dome — Chama'
  }, 'Bearer admin_tok');
  assert.equal(grantA.ok, true);
  assert.equal(grantA.account.status, 'active');
  assert.equal(grantA.account.teamSlug, 'rabson-nkhata');

  // Duplicate pastor account or duplicate team profile link is rejected
  await assert.rejects(
    svc.executeAction('admin.grantAccess', {
      uid: 'pastorA', position: 'Pastor', country: 'Zambia', churchLocationId: 'church_a'
    }, 'Bearer admin_tok'),
    (e) => e.status === 409
  );
  await assert.rejects(
    svc.executeAction('admin.grantAccess', {
      uid: 'pastorB', teamMemberId: 'tm_rabson', position: 'Pastor', country: 'Eswatini', churchLocationId: 'church_b'
    }, 'Bearer admin_tok'),
    (e) => e.status === 409
  );

  // Grant Pastor B cleanly on Church B
  await svc.executeAction('admin.grantAccess', {
    uid: 'pastorB',
    email: 'thabo@prayerdome.net',
    displayName: 'Pastor Thabo Dlamini',
    position: 'Branch Pastor',
    role: 'pastor',
    country: 'Eswatini',
    churchLocationId: 'church_b',
    churchLocationName: 'Prayer Dome — Mahlabane'
  }, 'Bearer admin_tok');

  // Test 3: Pastor A loads portal profile & linked team profile
  const pastorMe = await svc.executeAction('portal.me', {}, 'Bearer pastorA_tok');
  assert.equal(pastorMe.authorized, true);
  assert.equal(pastorMe.account.churchLocationId, 'church_a');
  assert.equal(pastorMe.teamProfile.slug, 'rabson-nkhata');

  // Test 4: Pastor A submits a weekly report
  const repRes = await svc.executeAction('portal.reports.save', {
    reportType: 'weekly',
    periodLabel: 'Week of 23 Nov 2026',
    attendance: 145,
    newMembers: 4,
    newVisitors: 9,
    status: 'submitted'
  }, 'Bearer pastorA_tok');
  assert.equal(repRes.ok, true);
  assert.equal(db._store.get('ministryReports').get(repRes.id).status, 'submitted');

  // Test 5: Cross-congregation & cross-pastoral-care access denied
  await svc.executeAction('portal.congregation.save', {
    fullName: 'Member in Church A',
    recordType: 'member'
  }, 'Bearer pastorA_tok');
  const congAList = await svc.executeAction('portal.congregation.list', {}, 'Bearer pastorA_tok');
  assert.equal(congAList.items.length, 1);
  assert.equal(congAList.items[0].churchLocationId, 'church_a');

  await assert.rejects(
    svc.executeAction('portal.congregation.list', { churchLocationId: 'church_b' }, 'Bearer pastorA_tok'),
    (e) => e.status === 403
  );
  await assert.rejects(
    svc.executeAction('portal.care.list', { churchLocationId: 'church_b' }, 'Bearer pastorA_tok'),
    (e) => e.status === 403
  );

  // Test 9: Pastor cannot escalate themselves or suspend others
  await assert.rejects(
    svc.executeAction('admin.setStatus', { uid: 'pastorB', status: 'suspended' }, 'Bearer pastorA_tok'),
    (e) => e.status === 403
  );

  // Test 6: Admin suspends Pastor A — access blocked, history & user account preserved
  await svc.executeAction('admin.setStatus', { uid: 'pastorA', status: 'suspended', reason: 'Leave of absence' }, 'Bearer admin_tok');
  const suspendedMe = await svc.executeAction('portal.me', {}, 'Bearer pastorA_tok');
  assert.equal(suspendedMe.authorized, false);
  await assert.rejects(
    svc.executeAction('portal.congregation.list', {}, 'Bearer pastorA_tok'),
    (e) => e.status === 403
  );
  assert.ok(db._store.get('users').get('pastorA'));
  assert.ok(db._store.get('teamMembers').get('tm_rabson'));
  assert.ok(db._store.get('ministryReports').get(repRes.id));

  // Test 7: Admin restores Pastor A — access restored
  await svc.executeAction('admin.setStatus', { uid: 'pastorA', status: 'active' }, 'Bearer admin_tok');
  const restoredMe = await svc.executeAction('portal.me', {}, 'Bearer pastorA_tok');
  assert.equal(restoredMe.authorized, true);

  // Test 8: Admin revokes Pastor A — portal revoked, normal member account & public profile preserved
  await svc.executeAction('admin.setStatus', { uid: 'pastorA', status: 'revoked', reason: 'Reassigned' }, 'Bearer admin_tok');
  const revokedMe = await svc.executeAction('portal.me', {}, 'Bearer pastorA_tok');
  assert.equal(revokedMe.authorized, false);
  assert.equal(revokedMe.status, 'revoked');
  assert.ok(db._store.get('users').get('pastorA'));
  assert.ok(db._store.get('teamMembers').get('tm_rabson'));

  // Secure Invitation issuance & email-bound acceptance
  const inv = await svc.executeAction('admin.createInvitation', {
    fullName: 'Invited Pastor',
    email: 'member@prayerdome.net',
    position: 'District Pastor',
    country: 'Kenya',
    churchLocationId: 'church_ke',
    churchLocationName: 'Prayer Dome — Nairobi'
  }, 'Bearer admin_tok');
  assert.equal(inv.ok, true);
  const url = new URL('https://prayerdome.net' + inv.activationPath);
  const token = url.searchParams.get('token');
  // Wrong user cannot accept another email's invitation
  await assert.rejects(
    svc.executeAction('invitation.accept', { inviteId: inv.inviteId, token }, 'Bearer pastorB_tok'),
    (e) => e.status === 403
  );
  // Matching user activates invitation cleanly
  const accepted = await svc.executeAction('invitation.accept', { inviteId: inv.inviteId, token }, 'Bearer member_tok');
  assert.equal(accepted.ok, true);
  assert.equal(accepted.account.status, 'active');
  assert.equal(accepted.account.country, 'Kenya');
});

test('PDApp.roles.pastor dynamically injects/removes Pastor Portal nav tab and checks Firestore status', async () => {
  const pdApp = read('assets/pd-app.js');
  const docs = {
    'pastorAccounts/active_p': { uid: 'active_p', status: 'active', displayName: 'Pastor Active', role: 'pastor' },
    'pastorAccounts/suspended_p': { uid: 'suspended_p', status: 'suspended', displayName: 'Pastor Suspended', role: 'pastor' },
    'pastorAccounts/revoked_p': { uid: 'revoked_p', status: 'revoked', displayName: 'Pastor Revoked', role: 'pastor' }
  };
  const dom = new JSDOM(`<!doctype html><html><body>
    <nav id="mainNavBar"><a href="index.html">Home</a><a id="btn-admin" href="admin.html">Admin</a></nav>
    <div id="pdDrawer"><div class="pd-drawer-body"><div class="pd-drawer-group"></div></div></div>
  </body></html>`, {
    url: 'https://prayerdome.net/index.html',
    runScripts: 'outside-only',
    beforeParse(win) {
      win.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
      win.scrollTo = () => {};
      win.requestAnimationFrame = (cb) => win.setTimeout(() => cb(Date.now()), 16);
      win.cancelAnimationFrame = (id) => win.clearTimeout(id);
    }
  });
  const { window } = dom;
  window.eval(pdApp);
  window.PDApp.setFirestore({
    db: {},
    doc: (db, c, id) => ({ c, id }),
    getDoc: async (ref) => {
      const val = docs[`${ref.c}/${ref.id}`];
      return { exists: () => !!val, data: () => val || {} };
    }
  });

  // Normal member -> tab hidden
  assert.equal(await window.PDApp.roles.pastor({ uid: 'ordinary' }), 'none');
  assert.equal(window.document.getElementById('btn-pastor-portal'), null);
  assert.equal(window.document.getElementById('pdDrawerPastorLink'), null);

  // Active pastor -> tab injected
  assert.equal(await window.PDApp.roles.pastor({ uid: 'active_p' }), 'pastor');
  assert.ok(window.document.getElementById('btn-pastor-portal'));
  assert.ok(window.document.getElementById('pdDrawerPastorLink'));

  // Suspended pastor -> tab removed
  assert.equal(await window.PDApp.roles.pastor({ uid: 'suspended_p' }), 'none');
  assert.equal(window.document.getElementById('btn-pastor-portal'), null);
  assert.equal(window.document.getElementById('pdDrawerPastorLink'), null);

  // Revoked pastor -> tab removed
  assert.equal(await window.PDApp.roles.pastor({ uid: 'revoked_p' }), 'none');
  assert.equal(window.document.getElementById('btn-pastor-portal'), null);

  window.close();
});

test('Security rules, Admin Console, Pastor Portal, and routing files contain all required guards', () => {
  const rules = read('firestore.rules');
  [
    'pastorAccounts/{uid}',
    'pastorInvitations/{inviteId}',
    'pastorCongregations/{memberId}',
    'ministryReports/{reportId}',
    'ministrySubmissions/{submissionId}',
    'pastoralCareRecords/{recordId}',
    'churchProgrammes/{programmeId}',
    'pastorMessages/{messageId}',
    'pastorActivityLogs/{logId}',
    'settings/pastorWorkflow',
    'isActivePastor()',
    'hasPastorPerm('
  ].forEach((token) => assert.ok(rules.includes(token), `firestore.rules missing ${token}`));

  const adminHtml = read('admin.html');
  [
    'view-pastor-accounts',
    'view-pastor-invitations',
    'view-pastor-permissions',
    'view-pastor-directory',
    'view-ministry-reports',
    'view-pastor-activity-logs',
    'pd-pastor-admin.js'
  ].forEach((token) => assert.ok(adminHtml.includes(token), `admin.html missing ${token}`));

  const portalHtml = read('pastor-portal.html');
  [
    'ppAuthGate',
    'ppAppShell',
    'pp-view-dashboard',
    'pp-view-profile',
    'pp-view-church',
    'pp-view-congregation',
    'pp-view-events',
    'pp-view-sermons',
    'pp-view-care',
    'pp-view-reports',
    'pp-view-comms',
    'pd-responsive-fix.css',
    'pd-pastor-portal.js'
  ].forEach((token) => assert.ok(portalHtml.includes(token), `pastor-portal.html missing ${token}`));

  const sw = read('sw.js');
  assert.ok(sw.includes('/pastor-portal'), 'sw.js must keep /pastor-portal network-only');

  const vercel = JSON.parse(read('vercel.json'));
  assert.ok(vercel.rewrites.some((r) => r.source === '/api/pastor' && r.destination === '/api/system?op=pastor'));
  assert.ok(vercel.rewrites.some((r) => r.source === '/pastor-portal' && r.destination === '/pastor-portal.html'));
  // /pastors/<slug> used to deep-link the team page; individual profiles now
  // live at /team/<slug>, so the old address is a permanent redirect.
  const redirects = Array.isArray(vercel.redirects) ? vercel.redirects : [];
  assert.ok(redirects.some((r) => r.source === '/pastors/:slug' && r.destination === '/team/:slug'));
  assert.ok(vercel.rewrites.some((r) => r.source === '/team/:slug' && r.destination === '/api/system?op=team-profile&slug=:slug'));
});
