/*!
 * Prayer Dome — Admin Console Pastor Management Suite
 * ===========================================================================
 * Integrates 6 Pastor Management modules cleanly into admin.html:
 *   1. Pastor Accounts       (view-pastor-accounts)
 *   2. Pastor Invitations    (view-pastor-invitations)
 *   3. Pastor Permissions    (view-pastor-permissions)
 *   4. Pastor Directory      (view-pastor-directory)
 *   5. Ministry Reports      (view-ministry-reports)
 *   6. Pastor Activity Logs  (view-pastor-activity-logs)
 */
import { sendPasswordResetEmail } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";

const M = () => window.PDPastor;

let bridge = null;
const cache = {
  users: [],
  teamMembers: [],
  locations: [],
  pastors: [],
  invitations: [],
  reports: [],
  submissions: [],
  congregations: [],
  logs: [],
  workflow: null,
  loadedAt: 0
};

function $(id) { return document.getElementById(id); }

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(msg, type) {
  if (bridge && typeof bridge.toast === 'function') bridge.toast(msg, type || 'success');
  else if (window.toast) window.toast(msg, type || 'success');
}

function fmtDate(val) {
  if (!val) return '—';
  let d = val;
  if (typeof d.toDate === 'function') d = d.toDate();
  else if (d.seconds) d = new Date(d.seconds * 1000);
  else d = new Date(d);
  if (!d || Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtDateTime(val) {
  if (!val) return 'Never';
  let d = val;
  if (typeof d.toDate === 'function') d = d.toDate();
  else if (d.seconds) d = new Date(d.seconds * 1000);
  else d = new Date(d);
  if (!d || Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function statusPill(status) {
  const map = {
    active: { label: 'Active', bg: 'rgba(21,128,61,.12)', fg: '#15803d' },
    pending_invitation: { label: 'Pending Invitation', bg: 'rgba(217,119,6,.14)', fg: '#b45309' },
    suspended: { label: 'Suspended', bg: 'rgba(234,88,12,.14)', fg: '#c2410c' },
    revoked: { label: 'Revoked', bg: 'rgba(220,38,38,.12)', fg: '#b91c1c' },
    draft: { label: 'Draft', bg: 'rgba(100,116,139,.14)', fg: '#475569' },
    submitted: { label: 'Submitted', bg: 'rgba(14,165,233,.14)', fg: '#0369a1' },
    under_review: { label: 'Under Review', bg: 'rgba(217,119,6,.14)', fg: '#b45309' },
    approved: { label: 'Approved', bg: 'rgba(21,128,61,.12)', fg: '#15803d' },
    returned_for_revision: { label: 'Returned for Revision', bg: 'rgba(220,38,38,.12)', fg: '#b91c1c' },
    rejected: { label: 'Rejected', bg: 'rgba(220,38,38,.12)', fg: '#b91c1c' },
    pending: { label: 'Pending Approval', bg: 'rgba(217,119,6,.14)', fg: '#b45309' },
    accepted: { label: 'Accepted', bg: 'rgba(21,128,61,.12)', fg: '#15803d' }
  };
  const meta = map[status] || { label: status || 'Unknown', bg: 'rgba(100,116,139,.12)', fg: '#475569' };
  return `<span style="display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;font-size:.72rem;font-weight:800;background:${meta.bg};color:${meta.fg};text-transform:uppercase;letter-spacing:.03em;">${esc(meta.label)}</span>`;
}

function builtInLocations() {
  const data = window.PDLocationsData && Array.isArray(window.PDLocationsData.BRANCHES)
    ? window.PDLocationsData.BRANCHES
    : [
        { id: 'freedom-zambia', name: 'Prayer Dome — Chama, Zambia', country: 'Zambia', region: 'Muchinga Province' },
        { id: 'prayer-dome-mahlabane', name: 'Prayer Dome — Mahlabane, Eswatini', country: 'Eswatini', region: 'Manzini Region' },
        { id: 'prayer-dome-hluthi', name: 'Prayer Dome — Hluthi, Eswatini', country: 'Eswatini', region: 'Shiselweni Region' }
      ];
  return data.map((b) => ({
    id: b.id,
    name: b.name || b.title || b.id,
    country: b.country || '',
    district: b.region || b.district || ''
  }));
}

async function callPastorApi(action, payload) {
  if (!bridge || !bridge.auth || !bridge.auth.currentUser) throw new Error('Administrator sign-in required.');
  const token = await bridge.auth.currentUser.getIdToken();
  const res = await fetch('/api/pastor', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
    body: JSON.stringify({ action, payload })
  });
  const json = await res.json().catch(() => null);
  if (res.ok && json && json.ok) return json;
  const errMsg = json && json.error && json.error.message;
  throw new Error(errMsg || `Request failed (${res.status})`);
}

async function logAdminAction(entry) {
  try {
    const fs = bridge.firestore;
    const user = bridge.auth.currentUser;
    await fs.addDoc(fs.collection(bridge.db, 'pastorActivityLogs'), {
      actorUid: user ? user.uid : 'admin',
      actorEmail: user ? (user.email || '') : '',
      actorName: 'Administrator',
      actorRole: 'admin',
      targetUid: entry.targetUid || '',
      targetName: entry.targetName || '',
      action: entry.action || '',
      module: entry.module || 'pastor_management',
      details: entry.details || '',
      churchLocationId: entry.churchLocationId || '',
      country: entry.country || '',
      timestamp: fs.serverTimestamp()
    });
  } catch (e) {}
}

async function refreshAllData(force) {
  if (!bridge || !bridge.firestore) return;
  if (!force && cache.loadedAt && Date.now() - cache.loadedAt < 8000) return;
  const fs = bridge.firestore;
  const db = bridge.db;
  const [
    usersSnap,
    teamSnap,
    locSnap,
    pastorSnap,
    invSnap,
    repSnap,
    subSnap,
    congSnap,
    logSnap,
    wfSnap
  ] = await Promise.all([
    fs.getDocs(fs.collection(db, 'users')).catch(() => null),
    fs.getDocs(fs.collection(db, 'teamMembers')).catch(() => null),
    fs.getDocs(fs.collection(db, 'churchLocations')).catch(() => null),
    fs.getDocs(fs.collection(db, 'pastorAccounts')).catch(() => null),
    fs.getDocs(fs.collection(db, 'pastorInvitations')).catch(() => null),
    fs.getDocs(fs.collection(db, 'ministryReports')).catch(() => null),
    fs.getDocs(fs.collection(db, 'ministrySubmissions')).catch(() => null),
    fs.getDocs(fs.collection(db, 'pastorCongregations')).catch(() => null),
    fs.getDocs(fs.query(fs.collection(db, 'pastorActivityLogs'), fs.orderBy('timestamp', 'desc'), fs.limit(120))).catch(() => null),
    fs.getDoc(fs.doc(db, 'settings', 'pastorWorkflow')).catch(() => null)
  ]);

  cache.users = [];
  if (usersSnap) usersSnap.forEach((d) => cache.users.push(Object.assign({ uid: d.id }, d.data())));

  cache.teamMembers = [];
  if (teamSnap) teamSnap.forEach((d) => cache.teamMembers.push(Object.assign({ id: d.id }, d.data())));

  const locMap = new Map();
  builtInLocations().forEach((b) => locMap.set(b.id, b));
  if (locSnap) {
    locSnap.forEach((d) => {
      const x = d.data() || {};
      locMap.set(d.id, {
        id: d.id,
        name: x.name || x.title || d.id,
        country: x.country || '',
        district: x.region || x.district || x.city || ''
      });
    });
  }
  cache.locations = Array.from(locMap.values());

  const Pastor = M();
  cache.pastors = [];
  if (pastorSnap) {
    pastorSnap.forEach((d) => cache.pastors.push(Pastor ? Pastor.normalizeAccount(d.data(), d.id) : Object.assign({ uid: d.id }, d.data())));
  }
  cache.pastors.sort((a, b) => String(a.displayName || '').localeCompare(String(b.displayName || '')));

  cache.invitations = [];
  if (invSnap) invSnap.forEach((d) => cache.invitations.push(Object.assign({ id: d.id }, d.data())));

  cache.reports = [];
  if (repSnap) repSnap.forEach((d) => cache.reports.push(Object.assign({ id: d.id }, d.data())));

  cache.submissions = [];
  if (subSnap) subSnap.forEach((d) => cache.submissions.push(Object.assign({ id: d.id }, d.data())));

  cache.congregations = [];
  if (congSnap) congSnap.forEach((d) => cache.congregations.push(Object.assign({ id: d.id }, d.data())));

  cache.logs = [];
  if (logSnap) logSnap.forEach((d) => cache.logs.push(Object.assign({ id: d.id }, d.data())));

  cache.workflow = (wfSnap && wfSnap.exists())
    ? wfSnap.data()
    : (Pastor ? Pastor.DEFAULT_WORKFLOW : { requireApprovalFor: {}, directPublishUids: [] });

  cache.loadedAt = Date.now();
}

function locationOptionsHtml(selectedId) {
  return '<option value="">— Select church location —</option>' +
    cache.locations.map((l) => `<option value="${esc(l.id)}" data-name="${esc(l.name)}" data-country="${esc(l.country)}" data-district="${esc(l.district)}"${l.id === selectedId ? ' selected' : ''}>${esc(l.name)}${l.country ? ' (' + esc(l.country) + ')' : ''}</option>`).join('') +
    '<option value="__custom__">+ Enter custom / new church location</option>';
}

function teamProfileOptionsHtml(selectedId) {
  return '<option value="">— Create new linked Team Management profile —</option>' +
    cache.teamMembers.map((t) => `<option value="${esc(t.id)}"${t.id === selectedId ? ' selected' : ''}>${esc(t.name)} (${esc(t.title || t.role || 'Team')})</option>`).join('');
}

function renderPermissionCheckboxes(containerId, selectedPerms, roleId) {
  const el = $(containerId);
  const Pastor = M();
  if (!el || !Pastor) return;
  const effective = Pastor.sanitizePermissions(selectedPerms, roleId || 'pastor');
  el.innerHTML = Pastor.PERMISSIONS.map((p) => `
    <label style="display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid var(--border-color,#e2e8f0);border-radius:10px;font-size:.82rem;background:var(--bg-body,#f8fafc);cursor:pointer;">
      <input type="checkbox" class="pd-pastor-perm-cb" data-perm="${esc(p.key)}" ${effective[p.key] ? 'checked' : ''} style="margin-top:3px;width:16px;height:16px;">
      <span><strong>${esc(p.label)}</strong><br><small style="color:var(--text-sub,#64748b);">${esc(p.description)}</small></span>
    </label>
  `).join('');
}

function collectPermissionsFrom(containerId) {
  const perms = {};
  const el = $(containerId);
  if (!el) return perms;
  el.querySelectorAll('.pd-pastor-perm-cb').forEach((cb) => {
    perms[cb.getAttribute('data-perm')] = !!cb.checked;
  });
  return perms;
}

/* ================================================================ 1. ACCOUNTS */
function renderNetworkStats(targetId) {
  const el = $(targetId);
  if (!el) return;
  const active = cache.pastors.filter((p) => p.status === 'active').length;
  const suspended = cache.pastors.filter((p) => p.status === 'suspended').length;
  const pendingInv = cache.invitations.filter((i) => i.status === 'pending').length;
  const countries = new Set(cache.pastors.filter((p) => p.status === 'active' && p.country).map((p) => p.country.trim()));
  const churches = new Set(cache.pastors.filter((p) => p.status === 'active' && (p.churchLocationId || p.churchLocationName)).map((p) => p.churchLocationId || p.churchLocationName));
  const pendingReports = cache.reports.filter((r) => r.status === 'submitted' || r.status === 'under_review').length;
  const pendingSubs = cache.submissions.filter((s) => s.status === 'pending').length;
  const assistance = cache.reports.filter((r) => r.assistanceNeeded === true && r.status !== 'approved').length;

  const cards = [
    { label: 'Active Pastors', val: active, icon: 'pd-i-shield-check', color: '#15803d' },
    { label: 'Suspended', val: suspended, icon: 'pd-i-ban', color: '#c2410c' },
    { label: 'Pending Invitations', val: pendingInv, icon: 'pd-i-mail', color: '#b45309' },
    { label: 'Countries Covered', val: countries.size, icon: 'pd-i-globe', color: '#0369a1' },
    { label: 'Active Churches', val: churches.size, icon: 'pd-i-church', color: '#0a3c7e' },
    { label: 'Congregation Records', val: cache.congregations.length, icon: 'pd-i-users', color: '#0a3c7e' },
    { label: 'Reports in Review', val: pendingReports, icon: 'pd-i-file-text', color: '#b45309' },
    { label: 'Pending Approvals & Requests', val: pendingSubs + assistance, icon: 'pd-i-clipboard-check', color: '#b91c1c' }
  ];
  el.innerHTML = cards.map((c) => `
    <div class="stat-card" style="padding:14px 16px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <span style="font-size:.76rem;font-weight:700;color:var(--text-sub,#64748b);text-transform:uppercase;letter-spacing:.03em;">${esc(c.label)}</span>
        <i class="pd-i ${esc(c.icon)}" style="color:${c.color};font-size:18px;"></i>
      </div>
      <div style="font-size:1.5rem;font-weight:800;margin-top:6px;color:var(--text-main);">${esc(c.val)}</div>
    </div>
  `).join('');
}

function renderGrantUserSearchResults() {
  const listEl = $('paUserSearchResults');
  const queryText = String(($('paUserSearchInput') || {}).value || '').trim().toLowerCase();
  if (!listEl) return;
  const activePastorUids = new Set(cache.pastors.filter((p) => p.status !== 'revoked').map((p) => p.uid));
  const matches = cache.users.filter((u) => {
    if (!queryText) return true;
    const hay = [u.fullName, u.name, u.email, u.phone, u.branch, u.uid].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(queryText);
  }).slice(0, 20);

  if (!matches.length) {
    listEl.innerHTML = '<div style="padding:12px;font-size:.82rem;color:var(--text-sub,#64748b);">No matching registered Prayer Dome users found. Use <strong>Pastor Invitations</strong> if the pastor does not have an account yet.</div>';
    return;
  }
  listEl.innerHTML = matches.map((u) => {
    const name = u.fullName || u.name || u.email || u.uid;
    const hasAccount = activePastorUids.has(u.uid);
    return `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-bottom:1px solid var(--border-color,#e2e8f0);flex-wrap:wrap;">
        <div style="min-width:0;flex:1 1 200px;">
          <div style="font-weight:700;font-size:.85rem;">${esc(name)}</div>
          <div style="font-size:.76rem;color:var(--text-sub,#64748b);overflow-wrap:anywhere;">${esc(u.email || 'No email')} ${u.phone ? '· ' + esc(u.phone) : ''} ${u.branch ? '· ' + esc(u.branch) : ''}</div>
        </div>
        <div>
          ${hasAccount
            ? '<span style="font-size:.72rem;font-weight:800;color:#15803d;">Already linked</span>'
            : `<button type="button" class="btn btn-outline btn-sm pa-pick-user" data-uid="${esc(u.uid)}"><i class="pd-i pd-i-user-plus"></i> Select User</button>`}
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.pa-pick-user').forEach((btn) => {
    btn.addEventListener('click', () => {
      const uid = btn.getAttribute('data-uid');
      const user = cache.users.find((u) => u.uid === uid);
      if (!user) return;
      $('paSelectedUid').value = user.uid;
      $('paSelectedUserBanner').innerHTML = `<strong>Selected User:</strong> ${esc(user.fullName || user.email)} (${esc(user.email || user.uid)})`;
      $('paSelectedUserBanner').style.display = 'block';
      // Suggest matching Team Management member by name if available
      const nameLower = String(user.fullName || '').trim().toLowerCase();
      const matchedTeam = cache.teamMembers.find((t) => String(t.name || '').trim().toLowerCase() === nameLower);
      if (matchedTeam && $('paTeamMemberSelect')) {
        $('paTeamMemberSelect').value = matchedTeam.id;
      }
    });
  });
}

function renderPastorAccountsTable() {
  const tbody = $('paAccountsTableBody');
  if (!tbody) return;
  const search = String(($('paAccountsFilter') || {}).value || '').trim().toLowerCase();
  const statusFilter = String(($('paStatusFilter') || {}).value || 'all');

  const rows = cache.pastors.filter((p) => {
    if (statusFilter !== 'all' && p.status !== statusFilter) return false;
    if (!search) return true;
    return [p.displayName, p.email, p.phone, p.position, p.country, p.district, p.churchLocationName]
      .filter(Boolean).join(' ').toLowerCase().includes(search);
  });

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--text-sub,#64748b);">No pastor accounts match your filter.</td></tr>';
    return;
  }

  tbody.innerHTML = rows.map((p) => `
    <tr>
      <td>
        <div style="font-weight:700;">${esc(p.displayName || 'Unnamed Pastor')}</div>
        <div style="font-size:.76rem;color:var(--text-sub,#64748b);">${esc(p.email)}${p.phone ? ' · ' + esc(p.phone) : ''}</div>
        ${p.teamSlug ? `<div style="font-size:.72rem;"><a href="/pastors/${esc(p.teamSlug)}" target="_blank" rel="noopener">/pastors/${esc(p.teamSlug)}</a></div>` : ''}
      </td>
      <td>
        <div style="font-weight:600;">${esc(p.position || p.roleLabel)}</div>
        <div style="font-size:.75rem;color:var(--text-sub,#64748b);">${esc(p.roleLabel)} · ${esc(p.department)}</div>
      </td>
      <td>
        <div>${esc(p.churchLocationName || 'Unassigned')}</div>
        <div style="font-size:.75rem;color:var(--text-sub,#64748b);">${esc(p.country || '—')}${p.district ? ' · ' + esc(p.district) : ''}</div>
      </td>
      <td>${statusPill(p.status)}</td>
      <td style="font-size:.76rem;color:var(--text-sub,#64748b);">Last login: ${esc(fmtDateTime(p.lastLoginAt))}</td>
      <td>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-outline btn-sm pa-act-edit" data-uid="${esc(p.uid)}" title="Edit assignment & permissions"><i class="pd-i pd-i-pen"></i> Edit</button>
          ${p.status === 'active'
            ? `<button type="button" class="btn btn-outline btn-sm pa-act-suspend" data-uid="${esc(p.uid)}" style="color:#c2410c;"><i class="pd-i pd-i-ban"></i> Suspend</button>`
            : `<button type="button" class="btn btn-outline btn-sm pa-act-restore" data-uid="${esc(p.uid)}" style="color:#15803d;"><i class="pd-i pd-i-rotate-ccw"></i> Restore</button>`}
          ${p.status !== 'revoked'
            ? `<button type="button" class="btn btn-outline btn-sm pa-act-revoke" data-uid="${esc(p.uid)}" style="color:#b91c1c;"><i class="pd-i pd-i-shield-x"></i> Revoke</button>`
            : ''}
          ${p.email
            ? `<button type="button" class="btn btn-outline btn-sm pa-act-reset" data-uid="${esc(p.uid)}" title="Send password reset email"><i class="pd-i pd-i-key-round"></i> Reset</button>`
            : ''}
        </div>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('.pa-act-edit').forEach((b) => b.addEventListener('click', () => openPastorEdit(b.getAttribute('data-uid'))));
  tbody.querySelectorAll('.pa-act-suspend').forEach((b) => b.addEventListener('click', () => changePastorStatus(b.getAttribute('data-uid'), 'suspended')));
  tbody.querySelectorAll('.pa-act-restore').forEach((b) => b.addEventListener('click', () => changePastorStatus(b.getAttribute('data-uid'), 'active')));
  tbody.querySelectorAll('.pa-act-revoke').forEach((b) => b.addEventListener('click', () => changePastorStatus(b.getAttribute('data-uid'), 'revoked')));
  tbody.querySelectorAll('.pa-act-reset').forEach((b) => b.addEventListener('click', () => sendPastorReset(b.getAttribute('data-uid'))));
}

async function grantPastorAccess(event) {
  event.preventDefault();
  const Pastor = M();
  const uid = ($('paSelectedUid') || {}).value;
  if (!uid) { toast('Select a registered Prayer Dome user first.', 'error'); return; }
  const user = cache.users.find((u) => u.uid === uid);
  if (!user) { toast('Selected user record not found.', 'error'); return; }

  const existingPastor = cache.pastors.find((p) => p.uid === uid && p.status !== 'revoked');
  if (existingPastor && $('paEditModeUid').value !== uid) {
    toast('This user already has a Pastor Portal account. Edit their existing record instead.', 'error');
    return;
  }

  const locSelect = $('paChurchLocationSelect');
  let churchLocationId = locSelect ? locSelect.value : '';
  let churchLocationName = '';
  let country = String(($('paCountryInput') || {}).value || '').trim();
  let district = String(($('paDistrictInput') || {}).value || '').trim();

  if (churchLocationId === '__custom__') {
    const customName = String(($('paCustomChurchName') || {}).value || '').trim();
    if (!customName) { toast('Enter the new church or prayer centre name.', 'error'); return; }
    const fs = bridge.firestore;
    const newLocRef = fs.doc(fs.collection(bridge.db, 'churchLocations'));
    churchLocationId = newLocRef.id;
    churchLocationName = customName;
    await fs.setDoc(newLocRef, {
      name: customName,
      country: country || 'Zambia',
      region: district,
      status: 'active',
      priority: 50,
      createdAt: fs.serverTimestamp()
    });
  } else if (churchLocationId) {
    const loc = cache.locations.find((l) => l.id === churchLocationId);
    if (loc) {
      churchLocationName = loc.name;
      if (!country) country = loc.country;
      if (!district) district = loc.district;
    }
  }

  let teamMemberId = ($('paTeamMemberSelect') || {}).value || '';
  if (teamMemberId) {
    const clash = cache.pastors.find((p) => p.teamMemberId === teamMemberId && p.uid !== uid && p.status !== 'revoked');
    if (clash) {
      toast('That Team Management profile is already linked to ' + (clash.displayName || clash.email) + '.', 'error');
      return;
    }
  }

  const displayName = user.fullName || user.name || user.email || uid;
  const role = ($('paRoleSelect') || {}).value || 'pastor';
  const position = String(($('paPositionInput') || {}).value || '').trim() || (Pastor && Pastor.ROLES[role] ? Pastor.ROLES[role].label : 'Pastor');
  const department = String(($('paDepartmentInput') || {}).value || '').trim() || 'Pastoral Ministry';
  const responsibilities = String(($('paResponsibilitiesInput') || {}).value || '').trim();
  const permissions = collectPermissionsFrom('paGrantPermissionsGrid');
  const teamSlug = Pastor ? Pastor.slugOf(displayName) : '';

  const fs = bridge.firestore;
  if (!teamMemberId) {
    const tmRef = fs.doc(fs.collection(bridge.db, 'teamMembers'));
    teamMemberId = tmRef.id;
    await fs.setDoc(tmRef, {
      schemaVersion: 2,
      name: displayName,
      slug: teamSlug,
      title: position,
      role: Pastor && Pastor.ROLES[role] ? Pastor.ROLES[role].label : 'Pastor',
      department,
      category: country.toLowerCase().includes('zambia') ? 'zambia' : 'eswatini',
      country,
      churchLocationId,
      churchLocationName,
      pastorUid: uid,
      description: '',
      responsibilities,
      status: 'active',
      published: true,
      priority: 50,
      order: 50,
      emailPublic: false,
      publicEmail: '',
      archived: false,
      deceased: false,
      createdAt: fs.serverTimestamp(),
      updatedAt: fs.serverTimestamp()
    });
  } else {
    await fs.setDoc(fs.doc(bridge.db, 'teamMembers', teamMemberId), {
      pastorUid: uid,
      slug: teamSlug,
      churchLocationId,
      churchLocationName,
      country: country || undefined,
      updatedAt: fs.serverTimestamp()
    }, { merge: true });
  }

  const payload = {
    uid,
    email: user.email || '',
    displayName,
    phone: user.phone || '',
    photoUrl: user.photoURL || '',
    teamMemberId,
    teamSlug,
    position,
    title: position,
    role,
    department,
    country,
    district,
    churchLocationId,
    churchLocationName,
    responsibilities,
    permissions,
    allowUpdate: $('paEditModeUid').value === uid
  };

  try {
    await callPastorApi('admin.grantAccess', payload);
  } catch (apiErr) {
    // Direct Firestore fallback for verified admins if /api/pastor is not configured locally
    await fs.setDoc(fs.doc(bridge.db, 'pastorAccounts', uid), Object.assign({}, payload, {
      status: 'active',
      hierarchyLevel: Pastor && Pastor.ROLES[role] ? Pastor.ROLES[role].hierarchyLevel : 'local_church',
      grantedBy: bridge.auth.currentUser ? bridge.auth.currentUser.uid : 'admin',
      grantedAt: fs.serverTimestamp(),
      updatedAt: fs.serverTimestamp()
    }), { merge: true });
    await logAdminAction({
      targetUid: uid,
      targetName: displayName,
      action: 'grant_pastor_access',
      module: 'pastor_accounts',
      details: `Granted ${role} access at ${churchLocationName || country}`,
      churchLocationId,
      country
    });
  }

  toast(`Pastor Portal access saved for ${displayName}.`);
  $('paEditModeUid').value = '';
  $('paGrantForm').reset();
  $('paSelectedUserBanner').style.display = 'none';
  await refreshAllData(true);
  renderAccountsView();
}

function openPastorEdit(uid) {
  const p = cache.pastors.find((x) => x.uid === uid);
  if (!p) return;
  $('paEditModeUid').value = p.uid;
  $('paSelectedUid').value = p.uid;
  $('paSelectedUserBanner').innerHTML = `<strong>Editing Pastor Account:</strong> ${esc(p.displayName)} (${esc(p.email)})`;
  $('paSelectedUserBanner').style.display = 'block';
  $('paRoleSelect').value = p.role || 'pastor';
  $('paPositionInput').value = p.position || '';
  $('paDepartmentInput').value = p.department || '';
  $('paCountryInput').value = p.country || '';
  $('paDistrictInput').value = p.district || '';
  $('paChurchLocationSelect').value = p.churchLocationId || '';
  $('paTeamMemberSelect').value = p.teamMemberId || '';
  $('paResponsibilitiesInput').value = p.responsibilities || '';
  renderPermissionCheckboxes('paGrantPermissionsGrid', p.permissions, p.role);
  $('paGrantForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function changePastorStatus(uid, nextStatus) {
  const p = cache.pastors.find((x) => x.uid === uid);
  if (!p) return;
  const verb = nextStatus === 'suspended' ? 'Suspend' : nextStatus === 'revoked' ? 'Permanently revoke' : 'Restore';
  const reason = window.prompt(`${verb} Pastor Portal access for ${p.displayName || p.email}?\n\nNote: Normal Prayer Dome account, public team profile, congregation records and ministry history are preserved.\nOptional reason:`, '') ;
  if (reason === null) return;
  try {
    await callPastorApi('admin.setStatus', { uid, status: nextStatus, reason });
  } catch (e) {
    const fs = bridge.firestore;
    const patch = { status: nextStatus, updatedAt: fs.serverTimestamp() };
    if (nextStatus === 'suspended') { patch.suspendedAt = fs.serverTimestamp(); patch.suspendedReason = reason; }
    if (nextStatus === 'revoked') { patch.revokedAt = fs.serverTimestamp(); patch.revokedReason = reason; }
    if (nextStatus === 'active') { patch.restoredAt = fs.serverTimestamp(); patch.suspendedReason = ''; }
    await fs.setDoc(fs.doc(bridge.db, 'pastorAccounts', uid), patch, { merge: true });
    await logAdminAction({
      targetUid: uid,
      targetName: p.displayName || p.email,
      action: `status_${nextStatus}`,
      module: 'pastor_accounts',
      details: `Changed pastor status to ${nextStatus}${reason ? ': ' + reason : ''}`,
      churchLocationId: p.churchLocationId,
      country: p.country
    });
  }
  toast(`Pastor status updated to ${nextStatus.replace('_', ' ')}.`);
  await refreshAllData(true);
  renderAccountsView();
}

async function sendPastorReset(uid) {
  const p = cache.pastors.find((x) => x.uid === uid);
  if (!p || !p.email) return;
  try {
    await sendPasswordResetEmail(bridge.auth, p.email);
    await logAdminAction({
      targetUid: uid,
      targetName: p.displayName,
      action: 'password_reset_sent',
      module: 'pastor_accounts',
      details: `Triggered password reset email to ${p.email}`,
      churchLocationId: p.churchLocationId,
      country: p.country
    });
    toast(`Password reset link sent to ${p.email}.`);
  } catch (e) {
    toast('Could not send reset email: ' + (e && e.message), 'error');
  }
}

function renderAccountsView() {
  renderNetworkStats('paNetworkStats');
  if ($('paChurchLocationSelect')) $('paChurchLocationSelect').innerHTML = locationOptionsHtml($('paChurchLocationSelect').value);
  if ($('paTeamMemberSelect')) $('paTeamMemberSelect').innerHTML = teamProfileOptionsHtml($('paTeamMemberSelect').value);
  if ($('paGrantPermissionsGrid') && !$('paGrantPermissionsGrid').children.length) {
    renderPermissionCheckboxes('paGrantPermissionsGrid', null, $('paRoleSelect') ? $('paRoleSelect').value : 'pastor');
  }
  renderGrantUserSearchResults();
  renderPastorAccountsTable();
}

/* ================================================================ 2. INVITATIONS */
async function createPastorInvitation(event) {
  event.preventDefault();
  const fullName = String(($('piFullName') || {}).value || '').trim();
  const email = String(($('piEmail') || {}).value || '').trim();
  if (!fullName || !email) { toast('Full name and email are required.', 'error'); return; }
  const role = ($('piRole') || {}).value || 'pastor';
  const locId = ($('piChurchLocation') || {}).value || '';
  const loc = cache.locations.find((l) => l.id === locId);
  const payload = {
    fullName,
    email,
    phone: String(($('piPhone') || {}).value || '').trim(),
    position: String(($('piPosition') || {}).value || '').trim() || 'Pastor',
    role,
    department: String(($('piDepartment') || {}).value || '').trim() || 'Pastoral Ministry',
    country: String(($('piCountry') || {}).value || '').trim() || (loc ? loc.country : ''),
    district: String(($('piDistrict') || {}).value || '').trim() || (loc ? loc.district : ''),
    churchLocationId: locId,
    churchLocationName: loc ? loc.name : '',
    teamMemberId: ($('piTeamMember') || {}).value || '',
    permissions: M().defaultPermissionsForRole(role)
  };
  try {
    const res = await callPastorApi('admin.createInvitation', payload);
    const fullLink = window.location.origin + res.activationPath;
    if ($('piGeneratedLinkBox')) {
      $('piGeneratedLinkBox').style.display = 'block';
      $('piGeneratedLinkInput').value = fullLink;
    }
    toast('Pastor invitation created. Share the activation link securely with the pastor.');
  } catch (e) {
    // Fallback if /api/pastor unavailable
    const fs = bridge.firestore;
    const ref = await fs.addDoc(fs.collection(bridge.db, 'pastorInvitations'), Object.assign({}, payload, {
      emailLower: email.toLowerCase(),
      status: 'pending',
      invitedBy: bridge.auth.currentUser ? bridge.auth.currentUser.uid : 'admin',
      createdAt: fs.serverTimestamp()
    }));
    if ($('piGeneratedLinkBox')) {
      $('piGeneratedLinkBox').style.display = 'block';
      $('piGeneratedLinkInput').value = window.location.origin + '/account?invite=' + encodeURIComponent(ref.id);
    }
    toast('Invitation record saved.');
  }
  $('piForm').reset();
  await refreshAllData(true);
  renderInvitationsView();
}

function renderInvitationsView() {
  if ($('piChurchLocation')) $('piChurchLocation').innerHTML = locationOptionsHtml();
  if ($('piTeamMember')) $('piTeamMember').innerHTML = teamProfileOptionsHtml();
  const tbody = $('piTableBody');
  if (!tbody) return;
  if (!cache.invitations.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--text-sub,#64748b);">No pastor invitations issued yet.</td></tr>';
    return;
  }
  tbody.innerHTML = cache.invitations.map((inv) => `
    <tr>
      <td><strong>${esc(inv.fullName)}</strong><br><small style="color:var(--text-sub,#64748b);">${esc(inv.email)}</small></td>
      <td>${esc(inv.position || inv.role)}<br><small style="color:var(--text-sub,#64748b);">${esc(inv.churchLocationName || inv.country || '—')}</small></td>
      <td>${statusPill(inv.status)}</td>
      <td style="font-size:.76rem;color:var(--text-sub,#64748b);">${esc(fmtDate(inv.createdAt))}</td>
      <td>
        ${inv.status === 'pending'
          ? `<button type="button" class="btn btn-outline btn-sm pi-revoke-btn" data-id="${esc(inv.id)}" style="color:#b91c1c;"><i class="pd-i pd-i-x"></i> Revoke</button>`
          : '—'}
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('.pi-revoke-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      await bridge.firestore.setDoc(bridge.firestore.doc(bridge.db, 'pastorInvitations', id), {
        status: 'revoked',
        updatedAt: bridge.firestore.serverTimestamp()
      }, { merge: true });
      toast('Invitation revoked.');
      await refreshAllData(true);
      renderInvitationsView();
    });
  });
}

/* ================================================================ 3. PERMISSIONS & WORKFLOW */
function renderPermissionsView() {
  const select = $('ppPastorSelect');
  if (select) {
    const prev = select.value;
    select.innerHTML = '<option value="">— Select pastor to configure permissions —</option>' +
      cache.pastors.map((p) => `<option value="${esc(p.uid)}"${p.uid === prev ? ' selected' : ''}>${esc(p.displayName)} (${esc(p.churchLocationName || p.country || p.roleLabel)})</option>`).join('');
  }
  const wf = (cache.workflow && cache.workflow.requireApprovalFor) || M().DEFAULT_WORKFLOW.requireApprovalFor;
  const map = {
    ppWfProfile: 'profileChanges',
    ppWfLocations: 'churchLocations',
    ppWfSermons: 'sermons',
    ppWfAnnouncements: 'announcements',
    ppWfEvents: 'events',
    ppWfReports: 'monthlyReports',
    ppWfAssignments: 'assignments'
  };
  Object.keys(map).forEach((elId) => {
    const cb = $(elId);
    if (cb) cb.checked = wf[map[elId]] !== false;
  });
}

function loadSelectedPastorPermissions() {
  const uid = ($('ppPastorSelect') || {}).value;
  const p = cache.pastors.find((x) => x.uid === uid);
  const directList = (cache.workflow && Array.isArray(cache.workflow.directPublishUids)) ? cache.workflow.directPublishUids : [];
  if (!p) {
    if ($('ppPermGrid')) $('ppPermGrid').innerHTML = '';
    return;
  }
  renderPermissionCheckboxes('ppPermGrid', p.permissions, p.role);
  if ($('ppSupervisedCountries')) $('ppSupervisedCountries').value = (p.supervisedCountries || []).join(', ');
  if ($('ppSupervisedDistricts')) $('ppSupervisedDistricts').value = (p.supervisedDistricts || []).join(', ');
  if ($('ppDirectPublishToggle')) $('ppDirectPublishToggle').checked = directList.includes(p.uid);
}

async function savePastorPermissions() {
  const uid = ($('ppPastorSelect') || {}).value;
  if (!uid) { toast('Select a pastor first.', 'error'); return; }
  const p = cache.pastors.find((x) => x.uid === uid);
  const perms = collectPermissionsFrom('ppPermGrid');
  const countries = String(($('ppSupervisedCountries') || {}).value || '').split(',').map((s) => s.trim()).filter(Boolean);
  const districts = String(($('ppSupervisedDistricts') || {}).value || '').split(',').map((s) => s.trim()).filter(Boolean);
  const directPublish = !!($('ppDirectPublishToggle') && $('ppDirectPublishToggle').checked);

  const fs = bridge.firestore;
  await fs.setDoc(fs.doc(bridge.db, 'pastorAccounts', uid), {
    permissions: perms,
    supervisedCountries: countries,
    supervisedDistricts: districts,
    updatedAt: fs.serverTimestamp()
  }, { merge: true });

  const wf = Object.assign({ requireApprovalFor: Object.assign({}, M().DEFAULT_WORKFLOW.requireApprovalFor), directPublishUids: [] }, cache.workflow || {});
  const set = new Set(Array.isArray(wf.directPublishUids) ? wf.directPublishUids : []);
  if (directPublish) set.add(uid); else set.delete(uid);
  wf.directPublishUids = Array.from(set);
  await fs.setDoc(fs.doc(bridge.db, 'settings', 'pastorWorkflow'), wf, { merge: true });

  await logAdminAction({
    targetUid: uid,
    targetName: p ? p.displayName : uid,
    action: 'update_permissions',
    module: 'pastor_permissions',
    details: 'Updated Pastor Portal RBAC permissions and supervisory scope',
    churchLocationId: p ? p.churchLocationId : '',
    country: p ? p.country : ''
  });
  toast('Pastor permissions saved.');
  await refreshAllData(true);
}

async function saveWorkflowSettings() {
  const wf = Object.assign({ requireApprovalFor: {}, directPublishUids: [] }, cache.workflow || {});
  wf.requireApprovalFor = {
    profileChanges: !!($('ppWfProfile') && $('ppWfProfile').checked),
    churchLocations: !!($('ppWfLocations') && $('ppWfLocations').checked),
    sermons: !!($('ppWfSermons') && $('ppWfSermons').checked),
    announcements: !!($('ppWfAnnouncements') && $('ppWfAnnouncements').checked),
    events: !!($('ppWfEvents') && $('ppWfEvents').checked),
    monthlyReports: !!($('ppWfReports') && $('ppWfReports').checked),
    assignments: !!($('ppWfAssignments') && $('ppWfAssignments').checked)
  };
  await bridge.firestore.setDoc(bridge.firestore.doc(bridge.db, 'settings', 'pastorWorkflow'), wf, { merge: true });
  toast('Approval workflow policy saved.');
  await refreshAllData(true);
}

/* ================================================================ 4. DIRECTORY */
function renderDirectoryView() {
  renderNetworkStats('pdNetworkStats');
  const countries = Array.from(new Set(cache.pastors.map((p) => p.country).filter(Boolean))).sort();
  const districts = Array.from(new Set(cache.pastors.map((p) => p.district).filter(Boolean))).sort();
  const cSel = $('pdFilterCountry');
  const dSel = $('pdFilterDistrict');
  const lSel = $('pdFilterChurch');
  if (cSel && cSel.options.length <= 1) {
    cSel.innerHTML = '<option value="">All Countries</option>' + countries.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  }
  if (dSel && dSel.options.length <= 1) {
    dSel.innerHTML = '<option value="">All Districts</option>' + districts.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
  }
  if (lSel && lSel.options.length <= 1) {
    lSel.innerHTML = '<option value="">All Church Locations</option>' + cache.locations.map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
  }

  const fCountry = ($('pdFilterCountry') || {}).value || '';
  const fDistrict = ($('pdFilterDistrict') || {}).value || '';
  const fChurch = ($('pdFilterChurch') || {}).value || '';
  const fStatus = ($('pdFilterStatus') || {}).value || '';
  const fQuery = String(($('pdFilterSearch') || {}).value || '').trim().toLowerCase();

  const rows = cache.pastors.filter((p) => {
    if (fCountry && p.country !== fCountry) return false;
    if (fDistrict && p.district !== fDistrict) return false;
    if (fChurch && p.churchLocationId !== fChurch) return false;
    if (fStatus && p.status !== fStatus) return false;
    if (fQuery && ![p.displayName, p.position, p.churchLocationName, p.country].filter(Boolean).join(' ').toLowerCase().includes(fQuery)) return false;
    return true;
  });

  const grid = $('pdDirectoryGrid');
  if (!grid) return;
  if (!rows.length) {
    grid.innerHTML = '<div class="empty-state">No pastors match the selected oversight filters.</div>';
    return;
  }
  grid.innerHTML = rows.map((p) => {
    const congCount = cache.congregations.filter((c) => c.churchLocationId && c.churchLocationId === p.churchLocationId).length;
    const repCount = cache.reports.filter((r) => r.pastorUid === p.uid).length;
    return `
      <div class="stat-card" style="padding:16px;display:flex;flex-direction:column;gap:10px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <div>
            <div style="font-weight:800;font-size:1rem;">${esc(p.displayName)}</div>
            <div style="font-size:.8rem;color:var(--text-sub,#64748b);">${esc(p.position)} · ${esc(p.roleLabel)}</div>
          </div>
          ${statusPill(p.status)}
        </div>
        <div style="font-size:.82rem;color:var(--text-main);">
          <div><i class="pd-i pd-i-church"></i> ${esc(p.churchLocationName || 'Unassigned location')}</div>
          <div><i class="pd-i pd-i-map-pin"></i> ${esc(p.country || '—')}${p.district ? ' · ' + esc(p.district) : ''}</div>
        </div>
        <div style="display:flex;gap:12px;font-size:.78rem;color:var(--text-sub,#64748b);border-top:1px solid var(--border-color,#e2e8f0);padding-top:8px;">
          <span><strong>${congCount}</strong> Congregation</span>
          <span><strong>${repCount}</strong> Reports</span>
          ${p.teamSlug ? `<a href="/pastors/${esc(p.teamSlug)}" target="_blank" rel="noopener" style="margin-left:auto;">Public Profile ↗</a>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

/* ================================================================ 5. REPORTS & APPROVALS */
function renderReportsView() {
  const rStatus = ($('mrStatusFilter') || {}).value || 'all';
  const rType = ($('mrTypeFilter') || {}).value || 'all';
  const rSearch = String(($('mrSearchInput') || {}).value || '').trim().toLowerCase();

  const reports = cache.reports.filter((r) => {
    if (rStatus !== 'all' && r.status !== rStatus) return false;
    if (rType !== 'all' && r.reportType !== rType) return false;
    if (rSearch && ![r.pastorName, r.churchLocationName, r.country, r.periodLabel].filter(Boolean).join(' ').toLowerCase().includes(rSearch)) return false;
    return true;
  });

  const repBody = $('mrReportsTableBody');
  if (repBody) {
    if (!reports.length) {
      repBody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--text-sub,#64748b);">No ministry reports match the current filters.</td></tr>';
    } else {
      repBody.innerHTML = reports.map((r) => `
        <tr>
          <td><strong>${esc(r.pastorName || r.pastorUid)}</strong><br><small style="color:var(--text-sub,#64748b);">${esc(r.churchLocationName || '')} (${esc(r.country || '—')})</small></td>
          <td><strong style="text-transform:capitalize;">${esc(r.reportType)}</strong><br><small>${esc(r.periodLabel || r.periodStart || '—')}</small></td>
          <td style="font-size:.8rem;">Att: <strong>${esc(r.attendance || 0)}</strong> · New: <strong>${esc(r.newMembers || 0)}</strong> · Visitors: <strong>${esc(r.newVisitors || 0)}</strong>${r.assistanceNeeded ? '<br><span style="color:#b91c1c;font-weight:700;">Assistance requested</span>' : ''}</td>
          <td>${statusPill(r.status)}${r.adminNote ? `<div style="font-size:.74rem;color:var(--text-sub,#64748b);margin-top:4px;">Note: ${esc(r.adminNote)}</div>` : ''}</td>
          <td style="font-size:.76rem;color:var(--text-sub,#64748b);">${esc(fmtDate(r.submittedAt || r.createdAt))}</td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn btn-outline btn-sm mr-review" data-id="${esc(r.id)}" data-status="under_review">Review</button>
              <button type="button" class="btn btn-outline btn-sm mr-review" data-id="${esc(r.id)}" data-status="approved" style="color:#15803d;">Approve</button>
              <button type="button" class="btn btn-outline btn-sm mr-review" data-id="${esc(r.id)}" data-status="returned_for_revision" style="color:#b91c1c;">Return</button>
            </div>
          </td>
        </tr>
      `).join('');
      repBody.querySelectorAll('.mr-review').forEach((btn) => {
        btn.addEventListener('click', () => reviewMinistryReport(btn.getAttribute('data-id'), btn.getAttribute('data-status')));
      });
    }
  }

  const subBody = $('mrSubmissionsTableBody');
  if (subBody) {
    const subs = cache.submissions;
    if (!subs.length) {
      subBody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:20px;color:var(--text-sub,#64748b);">No pending profile, location, announcement, or assignment requests.</td></tr>';
    } else {
      subBody.innerHTML = subs.map((s) => `
        <tr>
          <td><strong>${esc(s.pastorName || s.pastorUid)}</strong><br><small style="color:var(--text-sub,#64748b);">${esc(s.churchLocationName || '')}</small></td>
          <td><strong style="text-transform:capitalize;">${esc(String(s.kind || '').replace(/_/g, ' '))}</strong><br><small>${esc(s.title || s.summary || '')}</small></td>
          <td>${statusPill(s.status)}${s.adminNote ? `<div style="font-size:.74rem;color:var(--text-sub,#64748b);margin-top:4px;">${esc(s.adminNote)}</div>` : ''}</td>
          <td style="font-size:.76rem;">${esc(fmtDate(s.createdAt))}</td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn btn-outline btn-sm ms-decide" data-id="${esc(s.id)}" data-status="approved" style="color:#15803d;">Approve</button>
              <button type="button" class="btn btn-outline btn-sm ms-decide" data-id="${esc(s.id)}" data-status="returned_for_revision" style="color:#b45309;">Return</button>
              <button type="button" class="btn btn-outline btn-sm ms-decide" data-id="${esc(s.id)}" data-status="rejected" style="color:#b91c1c;">Reject</button>
            </div>
          </td>
        </tr>
      `).join('');
      subBody.querySelectorAll('.ms-decide').forEach((btn) => {
        btn.addEventListener('click', () => decideSubmission(btn.getAttribute('data-id'), btn.getAttribute('data-status')));
      });
    }
  }
}

async function reviewMinistryReport(id, nextStatus) {
  const rep = cache.reports.find((r) => r.id === id);
  if (!rep) return;
  const note = nextStatus === 'returned_for_revision'
    ? window.prompt('Feedback / revision instructions for the pastor:', rep.adminNote || '')
    : window.prompt('Optional review note:', rep.adminNote || '');
  if (note === null) return;
  const fs = bridge.firestore;
  await fs.setDoc(fs.doc(bridge.db, 'ministryReports', id), {
    status: nextStatus,
    adminNote: note,
    reviewedBy: bridge.auth.currentUser ? bridge.auth.currentUser.uid : 'admin',
    reviewedAt: fs.serverTimestamp(),
    updatedAt: fs.serverTimestamp()
  }, { merge: true });
  await logAdminAction({
    targetUid: rep.pastorUid,
    targetName: rep.pastorName,
    action: `report_${nextStatus}`,
    module: 'ministry_reports',
    details: `Marked ${rep.reportType} report (${rep.periodLabel}) as ${nextStatus}`,
    churchLocationId: rep.churchLocationId,
    country: rep.country
  });
  toast('Ministry report updated.');
  await refreshAllData(true);
  renderReportsView();
}

async function decideSubmission(id, nextStatus) {
  const sub = cache.submissions.find((s) => s.id === id);
  if (!sub) return;
  const note = window.prompt('Optional explanation or approval note:', sub.adminNote || '');
  if (note === null) return;
  const fs = bridge.firestore;
  await fs.setDoc(fs.doc(bridge.db, 'ministrySubmissions', id), {
    status: nextStatus,
    adminNote: note,
    reviewedBy: bridge.auth.currentUser ? bridge.auth.currentUser.uid : 'admin',
    reviewedAt: fs.serverTimestamp(),
    updatedAt: fs.serverTimestamp()
  }, { merge: true });

  // Apply approved profile changes directly to linked Team Management profile
  if (nextStatus === 'approved' && sub.kind === 'profile_change' && sub.teamMemberId && sub.payload) {
    const allowedPatch = {};
    ['title', 'role', 'department', 'responsibilities', 'description', 'scripture', 'image'].forEach((k) => {
      if (sub.payload[k] !== undefined) allowedPatch[k] = sub.payload[k];
    });
    allowedPatch.updatedAt = fs.serverTimestamp();
    await fs.setDoc(fs.doc(bridge.db, 'teamMembers', sub.teamMemberId), allowedPatch, { merge: true });
  }
  // Apply approved new church location request
  if (nextStatus === 'approved' && sub.kind === 'church_location' && sub.payload) {
    await fs.addDoc(fs.collection(bridge.db, 'churchLocations'), {
      name: sub.payload.name || sub.title,
      country: sub.payload.country || sub.country || '',
      region: sub.payload.district || '',
      address: sub.payload.address || '',
      status: 'active',
      priority: 60,
      createdAt: fs.serverTimestamp()
    });
  }

  await logAdminAction({
    targetUid: sub.pastorUid,
    targetName: sub.pastorName,
    action: `submission_${nextStatus}`,
    module: 'approvals',
    details: `${sub.kind} submission ${nextStatus}${note ? ': ' + note : ''}`,
    churchLocationId: sub.churchLocationId,
    country: sub.country
  });
  toast('Submission decision saved.');
  await refreshAllData(true);
  renderReportsView();
}

/* ================================================================ 6. LOGS */
function renderLogsView() {
  const q = String(($('plSearchInput') || {}).value || '').trim().toLowerCase();
  const tbody = $('plLogsTableBody');
  if (!tbody) return;
  const rows = cache.logs.filter((l) => {
    if (!q) return true;
    return [l.actorName, l.targetName, l.action, l.module, l.details, l.country].filter(Boolean).join(' ').toLowerCase().includes(q);
  });
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--text-sub,#64748b);">No pastor activity logs recorded yet.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((l) => `
    <tr>
      <td style="font-size:.76rem;color:var(--text-sub,#64748b);white-space:nowrap;">${esc(fmtDateTime(l.timestamp))}</td>
      <td><strong>${esc(l.actorName || l.actorEmail || l.actorUid)}</strong><br><small style="color:var(--text-sub,#64748b);">${esc(l.actorRole)}</small></td>
      <td><span style="font-weight:700;">${esc(l.action)}</span><br><small style="color:var(--text-sub,#64748b);">${esc(l.module)}</small></td>
      <td>${esc(l.targetName || '—')}</td>
      <td style="font-size:.82rem;">${esc(l.details)}</td>
    </tr>
  `).join('');
}

async function openView(viewId) {
  await refreshAllData(false);
  if (viewId === 'pastor-accounts') renderAccountsView();
  else if (viewId === 'pastor-invitations') renderInvitationsView();
  else if (viewId === 'pastor-permissions') renderPermissionsView();
  else if (viewId === 'pastor-directory') renderDirectoryView();
  else if (viewId === 'ministry-reports') renderReportsView();
  else if (viewId === 'pastor-activity-logs') renderLogsView();
}

function bindEvents() {
  if ($('paUserSearchInput')) $('paUserSearchInput').addEventListener('input', renderGrantUserSearchResults);
  if ($('paAccountsFilter')) $('paAccountsFilter').addEventListener('input', renderPastorAccountsTable);
  if ($('paStatusFilter')) $('paStatusFilter').addEventListener('change', renderPastorAccountsTable);
  if ($('paRoleSelect')) $('paRoleSelect').addEventListener('change', () => {
    renderPermissionCheckboxes('paGrantPermissionsGrid', null, $('paRoleSelect').value);
  });
  if ($('paChurchLocationSelect')) $('paChurchLocationSelect').addEventListener('change', () => {
    const val = $('paChurchLocationSelect').value;
    if ($('paCustomChurchRow')) $('paCustomChurchRow').style.display = val === '__custom__' ? 'block' : 'none';
    const loc = cache.locations.find((l) => l.id === val);
    if (loc) {
      if ($('paCountryInput') && !$('paCountryInput').value) $('paCountryInput').value = loc.country || '';
      if ($('paDistrictInput') && !$('paDistrictInput').value) $('paDistrictInput').value = loc.district || '';
    }
  });
  if ($('paGrantForm')) $('paGrantForm').addEventListener('submit', grantPastorAccess);
  if ($('piForm')) $('piForm').addEventListener('submit', createPastorInvitation);
  if ($('piCopyLinkBtn')) $('piCopyLinkBtn').addEventListener('click', () => {
    const inp = $('piGeneratedLinkInput');
    if (inp && inp.value) {
      navigator.clipboard.writeText(inp.value).then(() => toast('Activation link copied.'), () => {});
    }
  });
  if ($('ppPastorSelect')) $('ppPastorSelect').addEventListener('change', loadSelectedPastorPermissions);
  if ($('ppSavePermsBtn')) $('ppSavePermsBtn').addEventListener('click', savePastorPermissions);
  if ($('ppSaveWorkflowBtn')) $('ppSaveWorkflowBtn').addEventListener('click', saveWorkflowSettings);
  ['pdFilterCountry', 'pdFilterDistrict', 'pdFilterChurch', 'pdFilterStatus'].forEach((id) => {
    if ($(id)) $(id).addEventListener('change', renderDirectoryView);
  });
  if ($('pdFilterSearch')) $('pdFilterSearch').addEventListener('input', renderDirectoryView);
  if ($('mrStatusFilter')) $('mrStatusFilter').addEventListener('change', renderReportsView);
  if ($('mrTypeFilter')) $('mrTypeFilter').addEventListener('change', renderReportsView);
  if ($('mrSearchInput')) $('mrSearchInput').addEventListener('input', renderReportsView);
  if ($('plSearchInput')) $('plSearchInput').addEventListener('input', renderLogsView);
}

function whenViewOpens(id) {
  const section = document.getElementById('view-' + id);
  const nav = document.querySelector('.nav-item[data-view="' + id + '"]');
  if (nav) nav.addEventListener('click', () => setTimeout(() => openView(id), 80));
  if (!section) return;
  if (section.classList.contains('active')) openView(id);
  if (typeof MutationObserver === 'function') {
    const observer = new MutationObserver(() => {
      if (section.classList.contains('active')) openView(id);
    });
    observer.observe(section, { attributes: true, attributeFilter: ['class'] });
  }
}

window.loadPastorAdminView = openView;

function boot() {
  if (!window.PDAdmin || !window.PDAdmin.firestore) {
    setTimeout(boot, 300);
    return;
  }
  bridge = window.PDAdmin;
  bindEvents();
  [
    'pastor-accounts',
    'pastor-invitations',
    'pastor-permissions',
    'pastor-directory',
    'ministry-reports',
    'pastor-activity-logs'
  ].forEach(whenViewOpens);
}

boot();
