/*!
 * Prayer Dome — Pastor Portal Runtime
 * ===========================================================================
 * Restricted ministry workspace for administrator-authorized pastors.
 * Every panel enforces authentication, active pastor status, granular RBAC
 * permissions, and churchLocationId isolation.
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc,
  collection, query, where, orderBy, limit, getDocs, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyCxvql0r_aeerphxTA0UUedRppdBxGf7wo",
  authDomain: "prayer-dome.firebaseapp.com",
  projectId: "prayer-dome",
  storageBucket: "prayer-dome.firebasestorage.app",
  messagingSenderId: "198295153196",
  appId: "1:198295153196:web:1222b31948d7974ba3bf89"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const state = {
  user: null,
  account: null,
  teamProfile: null,
  workflow: null,
  congregation: [],
  events: [],
  sermons: [],
  programmes: [],
  careRecords: [],
  reports: [],
  submissions: [],
  messages: [],
  supervisedPastors: [],
  supervisedReports: [],
  activeTab: 'dashboard',
  unsubPastor: null
};

const M = () => window.PDPastor;
const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(msg, type) {
  if (window.PDApp && typeof window.PDApp.toast === 'function') {
    window.PDApp.toast(msg, type || 'success');
  }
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

function pill(status) {
  const map = {
    active: { label: 'Verified Active', bg: 'rgba(21,128,61,.14)', fg: '#15803d' },
    draft: { label: 'Draft', bg: 'rgba(100,116,139,.14)', fg: '#475569' },
    submitted: { label: 'Submitted', bg: 'rgba(14,165,233,.14)', fg: '#0369a1' },
    under_review: { label: 'Under Review', bg: 'rgba(217,119,6,.14)', fg: '#b45309' },
    approved: { label: 'Approved', bg: 'rgba(21,128,61,.14)', fg: '#15803d' },
    returned_for_revision: { label: 'Returned for Revision', bg: 'rgba(220,38,38,.14)', fg: '#b91c1c' },
    pending_approval: { label: 'Pending HQ Approval', bg: 'rgba(217,119,6,.14)', fg: '#b45309' },
    published: { label: 'Published', bg: 'rgba(21,128,61,.14)', fg: '#15803d' },
    pending: { label: 'Pending Approval', bg: 'rgba(217,119,6,.14)', fg: '#b45309' },
    rejected: { label: 'Rejected', bg: 'rgba(220,38,38,.14)', fg: '#b91c1c' }
  };
  const m = map[status] || { label: String(status || '—').replace(/_/g, ' '), bg: 'rgba(100,116,139,.14)', fg: '#475569' };
  return `<span class="pp-pill" style="background:${m.bg};color:${m.fg};">${esc(m.label)}</span>`;
}

function hasPerm(perm) {
  const Pastor = M();
  return Pastor ? Pastor.hasPermission(state.account, perm) : false;
}

function needsApproval(activityKey) {
  const Pastor = M();
  return Pastor ? Pastor.requiresApproval(state.workflow, activityKey, state.account && state.account.uid) : true;
}

async function logPastorActivity(action, moduleName, details) {
  if (!state.user || !state.account) return;
  try {
    await addDoc(collection(db, 'pastorActivityLogs'), {
      actorUid: state.user.uid,
      actorEmail: state.user.email || '',
      actorName: state.account.displayName || state.user.displayName || '',
      actorRole: state.account.role || 'pastor',
      targetUid: state.user.uid,
      targetName: state.account.displayName || '',
      action,
      module: moduleName,
      details,
      churchLocationId: state.account.churchLocationId || '',
      country: state.account.country || '',
      timestamp: serverTimestamp()
    });
  } catch (e) {}
}

function setPortalGate(mode, info) {
  const gate = $('ppAuthGate');
  const shell = $('ppAppShell');
  if (!gate || !shell) return;
  if (mode === 'authorized') {
    gate.style.display = 'none';
    shell.style.display = 'flex';
    return;
  }
  shell.style.display = 'none';
  gate.style.display = 'flex';
  const title = $('ppGateTitle');
  const desc = $('ppGateDesc');
  const cta = $('ppGateCta');
  if (mode === 'loading') {
    if (title) title.textContent = 'Verifying Pastor Authorisation...';
    if (desc) desc.textContent = 'Checking your Prayer Dome credentials and administrator permissions.';
    if (cta) cta.style.display = 'none';
  } else if (mode === 'signed-out') {
    if (title) title.textContent = 'Sign In Required';
    if (desc) desc.textContent = 'Please sign in with your authorised Prayer Dome pastor account to access the Pastor Portal.';
    if (cta) {
      cta.href = '/account?next=pastor-portal';
      cta.textContent = 'Sign In to Prayer Dome';
      cta.style.display = 'inline-flex';
    }
  } else {
    const status = (info && info.status) || 'none';
    if (title) title.textContent = status === 'suspended' ? 'Pastor Access Suspended' : status === 'revoked' ? 'Pastor Access Revoked' : 'Restricted Pastor Access';
    if (desc) {
      desc.textContent = status === 'suspended'
        ? 'Your Pastor Portal access is currently suspended by Prayer Dome administration. Your member account and historical ministry records remain intact.'
        : status === 'revoked'
          ? 'Your Pastor Portal access has been revoked. Your regular Prayer Dome account remains active; contact Prayer Dome headquarters if you believe this is an error.'
          : 'This portal is restricted to administrator-authorised Prayer Dome pastors. Ordinary member accounts cannot access this area.';
    }
    if (cta) {
      cta.href = '/account';
      cta.textContent = 'Return to My Account';
      cta.style.display = 'inline-flex';
    }
  }
}

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.pp-nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabId);
  });
  document.querySelectorAll('.pp-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === 'pp-view-' + tabId);
  });
  if ($('ppSidebar')) $('ppSidebar').classList.remove('open');
  if ($('ppScrim')) $('ppScrim').classList.remove('open');
}

function syncNavPermissions() {
  const permMap = {
    profile: hasPerm('manage_own_profile'),
    church: hasPerm('manage_church'),
    congregation: hasPerm('manage_congregation') || hasPerm('register_members'),
    events: hasPerm('manage_events'),
    sermons: hasPerm('submit_sermons'),
    care: hasPerm('manage_pastoral_care'),
    reports: hasPerm('submit_reports'),
    comms: hasPerm('communicate_hq'),
    oversight: hasPerm('supervise_pastors')
  };
  document.querySelectorAll('.pp-nav-btn[data-tab]').forEach((btn) => {
    const tab = btn.getAttribute('data-tab');
    if (tab === 'dashboard') { btn.style.display = 'flex'; return; }
    btn.style.display = permMap[tab] ? 'flex' : 'none';
  });
}

async function loadPortalData() {
  const acc = state.account;
  const uid = state.user.uid;
  const churchId = acc.churchLocationId || '__none__';

  const queries = [
    acc.teamMemberId ? getDoc(doc(db, 'teamMembers', acc.teamMemberId)).catch(() => null) : Promise.resolve(null),
    getDoc(doc(db, 'settings', 'pastorWorkflow')).catch(() => null),
    (hasPerm('manage_congregation') || hasPerm('register_members') || hasPerm('view_analytics'))
      ? getDocs(query(collection(db, 'pastorCongregations'), where('churchLocationId', '==', churchId))).catch(() => null)
      : Promise.resolve(null),
    getDocs(query(collection(db, 'events'), where('pastorUid', '==', uid))).catch(() => null),
    getDocs(query(collection(db, 'sermons'), where('pastorUid', '==', uid))).catch(() => null),
    getDocs(query(collection(db, 'churchProgrammes'), where('churchLocationId', '==', churchId))).catch(() => null),
    hasPerm('manage_pastoral_care')
      ? getDocs(query(collection(db, 'pastoralCareRecords'), where('pastorUid', '==', uid), where('churchLocationId', '==', churchId))).catch(() => null)
      : Promise.resolve(null),
    getDocs(query(collection(db, 'ministryReports'), where('pastorUid', '==', uid))).catch(() => null),
    getDocs(query(collection(db, 'ministrySubmissions'), where('pastorUid', '==', uid))).catch(() => null),
    getDocs(query(collection(db, 'pastorMessages'), where('recipientUid', 'in', ['all_pastors', uid]))).catch(() => null),
    getDocs(query(collection(db, 'pastorMessages'), where('senderUid', '==', uid))).catch(() => null)
  ];

  const [
    tmSnap, wfSnap, congSnap, evSnap, sermSnap, progSnap, careSnap, repSnap, subSnap, msgInSnap, msgOutSnap
  ] = await Promise.all(queries);

  state.teamProfile = tmSnap && tmSnap.exists() ? Object.assign({ id: tmSnap.id }, tmSnap.data()) : null;
  state.workflow = wfSnap && wfSnap.exists() ? wfSnap.data() : M().DEFAULT_WORKFLOW;

  const collect = (snap) => {
    const arr = [];
    if (snap) snap.forEach((d) => arr.push(Object.assign({ id: d.id }, d.data())));
    return arr;
  };
  state.congregation = collect(congSnap);
  state.events = collect(evSnap);
  state.sermons = collect(sermSnap);
  state.programmes = collect(progSnap);
  state.careRecords = collect(careSnap);
  state.reports = collect(repSnap);
  state.submissions = collect(subSnap);

  const msgMap = new Map();
  collect(msgInSnap).forEach((m) => msgMap.set(m.id, m));
  collect(msgOutSnap).forEach((m) => msgMap.set(m.id, m));
  state.messages = Array.from(msgMap.values());

  if (hasPerm('supervise_pastors')) {
    const allPastors = await getDocs(collection(db, 'pastorAccounts')).catch(() => null);
    state.supervisedPastors = collect(allPastors).filter((p) => M().canSupervise(acc, M().normalizeAccount(p, p.id)));
  }

  renderAll();
}

function renderAll() {
  renderHeaderAndDashboard();
  renderProfile();
  renderChurch();
  renderCongregation();
  renderEvents();
  renderSermons();
  renderCare();
  renderReports();
  renderComms();
  renderOversight();
}

function renderHeaderAndDashboard() {
  const acc = state.account;
  const tm = state.teamProfile;
  const photo = (tm && tm.image) || acc.photoUrl || state.user.photoURL || '/assets/avatar-default.svg';
  const slug = (tm && tm.slug) || acc.teamSlug || M().slugOf(acc.displayName);

  if ($('ppSidebarName')) $('ppSidebarName').textContent = acc.displayName || 'Pastor';
  if ($('ppSidebarLoc')) $('ppSidebarLoc').textContent = acc.churchLocationName || acc.country || 'Prayer Dome';
  if ($('ppWelcomeTitle')) $('ppWelcomeTitle').textContent = `Welcome, ${acc.displayName || 'Pastor'}`;
  if ($('ppWelcomeSub')) {
    $('ppWelcomeSub').textContent = `${acc.position || acc.roleLabel} · ${acc.churchLocationName || 'Assigned Church'} (${acc.country || 'Global'})`;
  }
  if ($('ppHeroPhoto')) {
    $('ppHeroPhoto').src = photo;
    $('ppHeroPhoto').onerror = () => { $('ppHeroPhoto').src = '/assets/avatar-default.svg'; };
  }
  if ($('ppVerifyBadge')) $('ppVerifyBadge').innerHTML = pill('active');
  if ($('ppPublicProfileLink')) {
    $('ppPublicProfileLink').href = slug ? `/pastors/${slug}` : '/team';
  }

  const upcomingCount = state.events.length + state.programmes.length;
  const pendingSubs = state.submissions.filter((s) => s.status === 'pending').length +
    state.reports.filter((r) => r.status === 'submitted' || r.status === 'under_review' || r.status === 'returned_for_revision').length;

  const statsEl = $('ppDashStats');
  if (statsEl) {
    statsEl.innerHTML = [
      { label: 'Congregation', value: state.congregation.filter((c) => c.recordType !== 'visitor').length, icon: 'pd-i-users' },
      { label: 'Visitors / Follow-ups', value: state.congregation.filter((c) => c.recordType === 'visitor').length, icon: 'pd-i-user-plus' },
      { label: 'Services & Events', value: upcomingCount, icon: 'pd-i-calendar-days' },
      { label: 'Pending Submissions', value: pendingSubs, icon: 'pd-i-clock' }
    ].map((s) => `
      <div class="pp-stat-card">
        <div class="pp-stat-top"><span>${esc(s.label)}</span><i class="pd-i ${esc(s.icon)}"></i></div>
        <div class="pp-stat-val">${esc(s.value)}</div>
      </div>
    `).join('');
  }

  const annEl = $('ppDashAnnouncements');
  if (annEl) {
    const hqMsgs = state.messages.filter((m) => m.recipientUid === 'all_pastors' || m.senderRole === 'admin').slice(0, 5);
    annEl.innerHTML = hqMsgs.length
      ? hqMsgs.map((m) => `<div class="pp-list-item"><strong>${esc(m.subject || 'Headquarters Notice')}</strong><p>${esc(m.body)}</p><small>${esc(fmtDate(m.createdAt))}</small></div>`).join('')
      : '<p class="pp-muted">No headquarters announcements yet.</p>';
  }

  const actEl = $('ppDashActivities');
  if (actEl) {
    const items = [];
    state.reports.slice(0, 3).forEach((r) => items.push(`Report (${r.reportType}): ${r.periodLabel || '—'} — ${r.status}`));
    state.sermons.slice(0, 2).forEach((s) => items.push(`Sermon: ${s.title}`));
    state.events.slice(0, 2).forEach((e) => items.push(`Event: ${e.title}`));
    actEl.innerHTML = items.length
      ? items.map((t) => `<div class="pp-list-item">${esc(t)}</div>`).join('')
      : '<p class="pp-muted">Submit your first ministry report, sermon, or event from the quick tools.</p>';
  }
}

function renderProfile() {
  const acc = state.account;
  const tm = state.teamProfile;
  const slug = (tm && tm.slug) || acc.teamSlug || M().slugOf(acc.displayName);
  if ($('ppProfName')) $('ppProfName').textContent = (tm && tm.name) || acc.displayName;
  if ($('ppProfTitle')) $('ppProfTitle').textContent = (tm && tm.title) || acc.position;
  if ($('ppProfChurch')) $('ppProfChurch').textContent = `${acc.churchLocationName || '—'} · ${acc.country || '—'}`;
  if ($('ppProfSlugUrl')) {
    const url = `https://prayerdome.net/pastors/${slug}`;
    $('ppProfSlugUrl').textContent = url;
    $('ppProfSlugUrl').href = `/pastors/${slug}`;
  }
  if ($('ppProfBio')) $('ppProfBio').value = (tm && tm.description) || acc.bio || '';
  if ($('ppProfScripture')) $('ppProfScripture').value = (tm && tm.scripture) || acc.favouriteScripture || '';
  if ($('ppProfOfficialNote')) {
    $('ppProfOfficialNote').textContent = needsApproval('profileChanges')
      ? 'Official changes (position, title, department, responsibilities) are sent to Headquarters for approval before publishing.'
      : 'You have direct-publish permission enabled for profile updates.';
  }
}

function renderChurch() {
  const acc = state.account;
  if ($('ppChurchHeading')) $('ppChurchHeading').textContent = acc.churchLocationName || 'Assigned Church Location';
  if ($('ppChurchMeta')) $('ppChurchMeta').textContent = `${acc.country || '—'}${acc.district ? ' · ' + acc.district : ''}`;
  const list = $('ppProgrammesList');
  if (!list) return;
  if (!state.programmes.length) {
    list.innerHTML = '<p class="pp-muted">No church programmes or branch announcements added yet.</p>';
    return;
  }
  list.innerHTML = state.programmes.map((p) => `
    <div class="pp-list-item">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
        <strong>${esc(p.title)}</strong>
        ${pill(p.published ? 'published' : 'pending_approval')}
      </div>
      <p>${esc(p.schedule || '')} ${p.description ? '— ' + esc(p.description) : ''}</p>
    </div>
  `).join('');
}

function renderCongregation() {
  const tbody = $('ppCongregationBody');
  if (!tbody) return;
  const search = String(($('ppCongSearch') || {}).value || '').trim().toLowerCase();
  const typeFilter = ($('ppCongTypeFilter') || {}).value || 'all';
  const rows = state.congregation.filter((m) => {
    if (typeFilter !== 'all' && m.recordType !== typeFilter) return false;
    if (search && ![m.fullName, m.phone, m.email, m.followUpStatus].filter(Boolean).join(' ').toLowerCase().includes(search)) return false;
    return true;
  });
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="pp-muted" style="text-align:center;padding:20px;">No congregation or visitor records found for your assigned church.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((m) => `
    <tr>
      <td><strong>${esc(m.fullName)}</strong><br><small class="pp-muted">${esc(m.gender || '')}</small></td>
      <td>${esc(m.phone || '—')}<br><small class="pp-muted">${esc(m.email || '')}</small></td>
      <td style="text-transform:capitalize;">${esc(m.recordType || 'member')}</td>
      <td>${pill(m.status || 'pending_approval')}<br><small class="pp-muted">Follow-up: ${esc(m.followUpStatus || 'new')}</small></td>
      <td style="font-size:.82rem;">${esc(m.followUpNotes || m.notes || '—')}</td>
    </tr>
  `).join('');
}

function renderEvents() {
  const list = $('ppEventsList');
  if (!list) return;
  if (!state.events.length) {
    list.innerHTML = '<p class="pp-muted">No church services or events submitted yet.</p>';
    return;
  }
  list.innerHTML = state.events.map((e) => `
    <div class="pp-list-item">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
        <strong>${esc(e.title)}</strong>
        ${pill(e.status || 'pending_approval')}
      </div>
      <p>${esc(e.date || '')} ${e.time ? '· ' + esc(e.time) : ''} · ${esc(e.location || state.account.churchLocationName || '')}</p>
      ${e.description ? `<small>${esc(e.description)}</small>` : ''}
    </div>
  `).join('');
}

function renderSermons() {
  const list = $('ppSermonsList');
  if (!list) return;
  if (!state.sermons.length) {
    list.innerHTML = '<p class="pp-muted">No sermons or teachings submitted yet.</p>';
    return;
  }
  list.innerHTML = state.sermons.map((s) => `
    <div class="pp-list-item">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
        <strong>${esc(s.title)}</strong>
        ${pill(s.published ? 'published' : 'pending_approval')}
      </div>
      <p>${esc(s.scripture || '')} · ${esc(s.category || 'Teaching')}</p>
      ${s.notes ? `<small>${esc(s.notes)}</small>` : ''}
    </div>
  `).join('');
}

function renderCare() {
  const list = $('ppCareList');
  if (!list) return;
  if (!state.careRecords.length) {
    list.innerHTML = '<p class="pp-muted">No confidential pastoral care records logged yet.</p>';
    return;
  }
  list.innerHTML = state.careRecords.map((c) => `
    <div class="pp-list-item">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
        <strong>${esc(c.subjectName)} — <span style="text-transform:capitalize;">${esc(String(c.careType || 'visit').replace(/_/g, ' '))}</span></strong>
        ${c.escalatedToLeadership ? '<span class="pp-pill" style="background:rgba(220,38,38,.12);color:#b91c1c;">Escalated to Senior Leadership</span>' : ''}
      </div>
      <p>${esc(c.summary)}</p>
      <small>Confidential · ${esc(fmtDate(c.createdAt))}</small>
    </div>
  `).join('');
}

function renderReports() {
  const tbody = $('ppReportsBody');
  if (!tbody) return;
  if (!state.reports.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="pp-muted" style="text-align:center;padding:20px;">No ministry reports submitted yet.</td></tr>';
    return;
  }
  tbody.innerHTML = state.reports.map((r) => `
    <tr>
      <td style="text-transform:capitalize;"><strong>${esc(r.reportType)}</strong></td>
      <td>${esc(r.periodLabel || r.periodStart || '—')}</td>
      <td>Att: ${esc(r.attendance || 0)} · New: ${esc(r.newMembers || 0)} · Visitors: ${esc(r.newVisitors || 0)}</td>
      <td>${pill(r.status)}${r.adminNote ? `<div class="pp-muted" style="font-size:.75rem;margin-top:4px;">Feedback: ${esc(r.adminNote)}</div>` : ''}</td>
      <td>
        ${(r.status === 'draft' || r.status === 'returned_for_revision')
          ? `<button type="button" class="pp-btn-outline pp-submit-draft" data-id="${esc(r.id)}">Submit Now</button>`
          : fmtDate(r.submittedAt || r.createdAt)}
      </td>
    </tr>
  `).join('');
  tbody.querySelectorAll('.pp-submit-draft').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      await setDoc(doc(db, 'ministryReports', id), {
        status: 'submitted',
        submittedAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      }, { merge: true });
      await logPastorActivity('report_submitted', 'ministry_reports', `Submitted ministry report (${id})`);
      toast('Ministry report submitted to Headquarters.');
      await loadPortalData();
    });
  });
}

function renderComms() {
  const list = $('ppMessagesList');
  if (!list) return;
  if (!state.messages.length) {
    list.innerHTML = '<p class="pp-muted">No messages or HQ notices yet.</p>';
    return;
  }
  list.innerHTML = state.messages.map((m) => `
    <div class="pp-list-item">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
        <strong>${esc(m.subject || 'Message')}</strong>
        <span class="pp-pill" style="background:rgba(10,60,126,.1);color:#0a3c7e;">${esc(m.category || 'notice')}</span>
      </div>
      <p>${esc(m.body)}</p>
      <small>From: ${esc(m.senderName || 'Headquarters')} · ${esc(fmtDate(m.createdAt))}</small>
    </div>
  `).join('');
}

function renderOversight() {
  const list = $('ppOversightList');
  if (!list || !hasPerm('supervise_pastors')) return;
  if (!state.supervisedPastors.length) {
    list.innerHTML = '<p class="pp-muted">No pastors currently fall within your assigned supervisory scope.</p>';
    return;
  }
  list.innerHTML = state.supervisedPastors.map((p) => `
    <div class="pp-list-item">
      <strong>${esc(p.displayName)}</strong> (${esc(p.position || p.role)})<br>
      <small>${esc(p.churchLocationName || '—')} · ${esc(p.country || '—')}${p.district ? ' · ' + esc(p.district) : ''}</small>
    </div>
  `).join('');
}

/* ================================================================ FORM HANDLERS */
function bindForms() {
  document.querySelectorAll('.pp-nav-btn[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });
  document.querySelectorAll('[data-pp-jump]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-pp-jump')));
  });
  if ($('ppMobileMenuBtn')) $('ppMobileMenuBtn').addEventListener('click', () => {
    if ($('ppSidebar')) $('ppSidebar').classList.toggle('open');
    if ($('ppScrim')) $('ppScrim').classList.toggle('open');
  });
  if ($('ppScrim')) $('ppScrim').addEventListener('click', () => {
    if ($('ppSidebar')) $('ppSidebar').classList.remove('open');
    $('ppScrim').classList.remove('open');
  });
  if ($('ppSignOutBtn')) $('ppSignOutBtn').addEventListener('click', () => signOut(auth));

  if ($('ppProfileForm')) $('ppProfileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('manage_own_profile')) { toast('Permission denied.', 'error'); return; }
    const description = $('ppProfBio').value.trim();
    const scripture = $('ppProfScripture').value.trim();
    if (state.account.teamMemberId) {
      await setDoc(doc(db, 'teamMembers', state.account.teamMemberId), {
        description,
        scripture,
        updatedAt: serverTimestamp()
      }, { merge: true });
    }
    const reqTitle = $('ppProfReqTitle').value.trim();
    const reqResp = $('ppProfReqResp').value.trim();
    if (reqTitle || reqResp) {
      await addDoc(collection(db, 'ministrySubmissions'), {
        pastorUid: state.user.uid,
        pastorName: state.account.displayName,
        teamMemberId: state.account.teamMemberId || '',
        churchLocationId: state.account.churchLocationId || '',
        churchLocationName: state.account.churchLocationName || '',
        kind: 'profile_change',
        title: reqTitle || 'Official Profile Change Request',
        payload: Object.assign({}, reqTitle ? { title: reqTitle } : {}, reqResp ? { responsibilities: reqResp } : {}),
        status: 'pending',
        createdAt: serverTimestamp()
      });
      $('ppProfReqTitle').value = '';
      $('ppProfReqResp').value = '';
      toast('Personal details saved; official profile changes sent to Headquarters for approval.');
    } else {
      toast('Profile bio and scripture updated.');
    }
    await logPastorActivity('profile_updated', 'my_profile', 'Updated Pastor Portal profile');
    await loadPortalData();
  });

  if ($('ppProgrammeForm')) $('ppProgrammeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('manage_church')) { toast('Permission denied.', 'error'); return; }
    const direct = !needsApproval('announcements');
    await addDoc(collection(db, 'churchProgrammes'), {
      pastorUid: state.user.uid,
      churchLocationId: state.account.churchLocationId,
      churchLocationName: state.account.churchLocationName,
      title: $('ppProgTitle').value.trim(),
      schedule: $('ppProgSchedule').value.trim(),
      description: $('ppProgDesc').value.trim(),
      published: direct,
      createdAt: serverTimestamp()
    });
    e.target.reset();
    toast(direct ? 'Church programme published.' : 'Church programme submitted for HQ approval.');
    await loadPortalData();
  });

  if ($('ppLocationReqForm')) $('ppLocationReqForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('manage_church')) { toast('Permission denied.', 'error'); return; }
    await addDoc(collection(db, 'ministrySubmissions'), {
      pastorUid: state.user.uid,
      pastorName: state.account.displayName,
      churchLocationId: state.account.churchLocationId || '',
      churchLocationName: state.account.churchLocationName || '',
      kind: 'church_location',
      title: $('ppLocReqName').value.trim(),
      country: $('ppLocReqCountry').value.trim(),
      payload: {
        name: $('ppLocReqName').value.trim(),
        country: $('ppLocReqCountry').value.trim(),
        district: $('ppLocReqDistrict').value.trim(),
        address: $('ppLocReqAddress').value.trim()
      },
      status: 'pending',
      createdAt: serverTimestamp()
    });
    e.target.reset();
    toast('New church location request submitted for administrator review.');
    await loadPortalData();
  });

  if ($('ppCongSearch')) $('ppCongSearch').addEventListener('input', renderCongregation);
  if ($('ppCongTypeFilter')) $('ppCongTypeFilter').addEventListener('change', renderCongregation);

  if ($('ppCongForm')) $('ppCongForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('manage_congregation') && !hasPerm('register_members')) {
      toast('Permission denied.', 'error'); return;
    }
    const payload = {
      fullName: $('ppCongName').value.trim(),
      phone: $('ppCongPhone').value.trim(),
      email: $('ppCongEmail').value.trim(),
      gender: $('ppCongGender').value,
      recordType: $('ppCongRecordType').value,
      followUpStatus: $('ppCongFollowUp').value,
      followUpNotes: $('ppCongNotes').value.trim(),
      status: $('ppCongApprovalReq').checked ? 'pending_approval' : 'active'
    };
    const check = M().validateCongregationPayload(payload);
    if (!check.ok) { toast(check.errors[0], 'error'); return; }
    await addDoc(collection(db, 'pastorCongregations'), Object.assign({}, payload, {
      churchLocationId: state.account.churchLocationId,
      churchLocationName: state.account.churchLocationName,
      country: state.account.country,
      district: state.account.district,
      pastorUid: state.user.uid,
      createdBy: state.user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }));
    await logPastorActivity('congregation_registered', 'my_congregation', `Added ${payload.recordType}: ${payload.fullName}`);
    e.target.reset();
    toast('Congregation record saved.');
    await loadPortalData();
  });

  if ($('ppEventForm')) $('ppEventForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('manage_events')) { toast('Permission denied.', 'error'); return; }
    const direct = !needsApproval('events');
    await addDoc(collection(db, 'events'), {
      title: $('ppEventTitle').value.trim(),
      category: $('ppEventCategory').value,
      date: $('ppEventDate').value,
      time: $('ppEventTime').value.trim(),
      location: $('ppEventLocation').value.trim() || state.account.churchLocationName,
      description: $('ppEventDesc').value.trim(),
      pastorUid: state.user.uid,
      pastorName: state.account.displayName,
      churchLocationId: state.account.churchLocationId,
      country: state.account.country,
      status: direct ? 'published' : 'pending_approval',
      createdAt: serverTimestamp()
    });
    await logPastorActivity('event_submitted', 'events', `Submitted event: ${$('ppEventTitle').value.trim()}`);
    e.target.reset();
    toast(direct ? 'Event published.' : 'Event submitted for Headquarters approval.');
    await loadPortalData();
  });

  if ($('ppSermonForm')) $('ppSermonForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('submit_sermons')) { toast('Permission denied.', 'error'); return; }
    const direct = !needsApproval('sermons');
    await addDoc(collection(db, 'sermons'), {
      title: $('ppSermonTitle').value.trim(),
      preacher: state.account.displayName,
      scripture: $('ppSermonScripture').value.trim(),
      category: $('ppSermonCategory').value,
      notes: $('ppSermonNotes').value.trim(),
      videoUrl: $('ppSermonMediaUrl').value.trim(),
      pastorUid: state.user.uid,
      churchLocationId: state.account.churchLocationId,
      country: state.account.country,
      published: direct,
      createdAt: serverTimestamp()
    });
    await logPastorActivity('sermon_submitted', 'sermons', `Submitted sermon: ${$('ppSermonTitle').value.trim()}`);
    e.target.reset();
    toast(direct ? 'Sermon published to Sermon Center.' : 'Sermon submitted for admin approval.');
    await loadPortalData();
  });

  if ($('ppCareForm')) $('ppCareForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('manage_pastoral_care')) { toast('Permission denied.', 'error'); return; }
    const payload = {
      subjectName: $('ppCareSubject').value.trim(),
      careType: $('ppCareType').value,
      summary: $('ppCareSummary').value.trim(),
      escalatedToLeadership: $('ppCareEscalate').checked
    };
    const check = M().validateCarePayload(payload);
    if (!check.ok) { toast(check.errors[0], 'error'); return; }
    await addDoc(collection(db, 'pastoralCareRecords'), Object.assign({}, payload, {
      pastorUid: state.user.uid,
      churchLocationId: state.account.churchLocationId,
      country: state.account.country,
      district: state.account.district,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }));
    await logPastorActivity('pastoral_care_logged', 'pastoral_care', `Logged confidential ${payload.careType} record`);
    e.target.reset();
    toast('Confidential pastoral care record saved.');
    await loadPortalData();
  });

  if ($('ppReportForm')) $('ppReportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('submit_reports')) { toast('Permission denied.', 'error'); return; }
    const status = e.submitter && e.submitter.value === 'draft' ? 'draft' : 'submitted';
    const payload = {
      reportType: $('ppRepType').value,
      periodLabel: $('ppRepPeriod').value.trim(),
      attendance: Number($('ppRepAttendance').value || 0),
      newMembers: Number($('ppRepNewMembers').value || 0),
      newVisitors: Number($('ppRepVisitors').value || 0),
      prayerMeetings: Number($('ppRepPrayers').value || 0),
      evangelismActivities: $('ppRepEvangelism').value.trim(),
      achievements: $('ppRepAchievements').value.trim(),
      challenges: $('ppRepChallenges').value.trim(),
      assistanceNeeded: $('ppRepAssist').checked,
      updates: $('ppRepUpdates').value.trim(),
      status
    };
    const check = M().validateReportPayload(payload);
    if (!check.ok) { toast(check.errors[0], 'error'); return; }
    await addDoc(collection(db, 'ministryReports'), Object.assign({}, payload, {
      pastorUid: state.user.uid,
      pastorName: state.account.displayName,
      teamMemberId: state.account.teamMemberId || '',
      churchLocationId: state.account.churchLocationId,
      churchLocationName: state.account.churchLocationName,
      country: state.account.country,
      district: state.account.district,
      submittedAt: status === 'submitted' ? serverTimestamp() : null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }));
    await logPastorActivity(status === 'submitted' ? 'report_submitted' : 'report_drafted', 'ministry_reports', `${payload.reportType} report (${payload.periodLabel})`);
    e.target.reset();
    toast(status === 'submitted' ? 'Ministry report submitted to Headquarters.' : 'Report saved as draft.');
    await loadPortalData();
  });

  if ($('ppMessageForm')) $('ppMessageForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!hasPerm('communicate_hq')) { toast('Permission denied.', 'error'); return; }
    await addDoc(collection(db, 'pastorMessages'), {
      senderUid: state.user.uid,
      senderName: state.account.displayName,
      senderRole: state.account.role,
      recipientUid: 'headquarters_admin',
      category: $('ppMsgCategory').value,
      subject: $('ppMsgSubject').value.trim(),
      body: $('ppMsgBody').value.trim(),
      churchLocationId: state.account.churchLocationId,
      country: state.account.country,
      createdAt: serverTimestamp()
    });
    await logPastorActivity('hq_message_sent', 'communication_centre', `Sent ${$('ppMsgCategory').value} to HQ`);
    e.target.reset();
    toast('Message sent to Prayer Dome Headquarters.');
    await loadPortalData();
  });
}

/* ================================================================ BOOT & GUARD */
bindForms();
setPortalGate('loading');

onAuthStateChanged(auth, async (user) => {
  if (state.unsubPastor) { try { state.unsubPastor(); } catch (e) {} state.unsubPastor = null; }
  state.user = user || null;
  if (!user) {
    if (window.PDApp && window.PDApp.roles) {
      window.PDApp.roles.forgetPastor();
      window.PDApp.roles.syncPastorNav(false);
    }
    setPortalGate('signed-out');
    return;
  }

  try {
    const snap = await getDoc(doc(db, 'pastorAccounts', user.uid));
    if (!snap.exists()) {
      if (window.PDApp && window.PDApp.roles) window.PDApp.roles.forgetPastor();
      setPortalGate('restricted', { status: 'none' });
      return;
    }
    const account = M().normalizeAccount(snap.data(), snap.id);
    if (!M().isActivePastor(account)) {
      if (window.PDApp && window.PDApp.roles) window.PDApp.roles.forgetPastor();
      setPortalGate('restricted', { status: account.status });
      return;
    }

    state.account = account;
    setDoc(doc(db, 'pastorAccounts', user.uid), {
      lastLoginAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }, { merge: true }).catch(() => {});

    if (window.PDApp && window.PDApp.roles) {
      window.PDApp.roles.syncPastorNav(true);
    }
    setPortalGate('authorized');
    syncNavPermissions();
    await loadPortalData();

    // Real-time revocation/suspension guard: immediately locks out if admin suspends or revokes mid-session
    state.unsubPastor = onSnapshot(doc(db, 'pastorAccounts', user.uid), (liveSnap) => {
      if (!liveSnap.exists()) {
        state.account = null;
        if (window.PDApp && window.PDApp.roles) window.PDApp.roles.forgetPastor();
        setPortalGate('restricted', { status: 'revoked' });
        return;
      }
      const nextAcc = M().normalizeAccount(liveSnap.data(), liveSnap.id);
      if (!M().isActivePastor(nextAcc)) {
        state.account = null;
        if (window.PDApp && window.PDApp.roles) window.PDApp.roles.forgetPastor();
        setPortalGate('restricted', { status: nextAcc.status });
        return;
      }
      state.account = nextAcc;
      syncNavPermissions();
      renderHeaderAndDashboard();
    });
  } catch (err) {
    console.error('Pastor Portal verification failed:', err);
    setPortalGate('restricted', { status: 'none' });
  }
});
