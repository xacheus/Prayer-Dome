/*!
 * Prayer Dome — Pastor Portal & Admin Management domain model
 * ===========================================================================
 * Single source of truth for:
 *   • Pastor account statuses & role presets
 *   • Granular role-based & custom permissions (excluding finance/admin/system)
 *   • Ministry hierarchy (HQ -> Country -> District -> Church -> Pastor)
 *   • Report & approval submission statuses and validation
 *   • Slug generation for public /pastors/<slug> profile links
 *
 * Works in browsers (window.PDPastor) and Node.js (module.exports).
 */
(function (global) {
  'use strict';

  var ACCOUNT_STATUSES = {
    pending_invitation: {
      id: 'pending_invitation',
      label: 'Pending Invitation',
      tone: 'warn',
      icon: 'pd-i-mail'
    },
    active: {
      id: 'active',
      label: 'Active',
      tone: 'ok',
      icon: 'pd-i-circle-check'
    },
    suspended: {
      id: 'suspended',
      label: 'Suspended',
      tone: 'warn',
      icon: 'pd-i-ban'
    },
    revoked: {
      id: 'revoked',
      label: 'Revoked',
      tone: 'bad',
      icon: 'pd-i-shield-x'
    }
  };

  var PERMISSIONS = [
    { key: 'manage_own_profile', label: 'Manage own profile', group: 'Profile & Church', description: 'Edit permitted bio, scripture and personal ministry details.' },
    { key: 'manage_church', label: 'View & manage assigned church', group: 'Profile & Church', description: 'Manage church details, programmes, announcements and activities for assigned branch.' },
    { key: 'manage_congregation', label: 'Manage assigned congregation', group: 'Congregation', description: 'View, search and update member and visitor records in assigned church.' },
    { key: 'register_members', label: 'Register new church members', group: 'Congregation', description: 'Register new congregation members, record visitors and submit membership approvals.' },
    { key: 'manage_events', label: 'Manage church events & services', group: 'Ministry & Teaching', description: 'Submit Sunday services, prayer meetings, conferences and local event schedules.' },
    { key: 'submit_sermons', label: 'Submit sermons & teachings', group: 'Ministry & Teaching', description: 'Submit sermons, sermon notes, Bible study materials and prayer topics.' },
    { key: 'submit_reports', label: 'Submit ministry reports', group: 'Reporting & Care', description: 'Submit weekly and monthly ministry, attendance and outreach reports.' },
    { key: 'manage_pastoral_care', label: 'Manage pastoral care records', group: 'Reporting & Care', description: 'Record visits, follow-ups, private prayer requests and counselling notes.' },
    { key: 'communicate_hq', label: 'Communicate with headquarters', group: 'Oversight & Comms', description: 'Receive announcements, send direct messages and request HQ assistance.' },
    { key: 'view_analytics', label: 'View assigned ministry analytics', group: 'Oversight & Comms', description: 'View congregation and attendance trends for the assigned church.' },
    { key: 'supervise_pastors', label: 'Supervise assigned pastors', group: 'Oversight & Comms', description: 'View reports and profiles for explicitly assigned pastors or countries only.' }
  ];

  var PERMISSION_KEYS = PERMISSIONS.map(function (p) { return p.key; });

  // Financial, wallet, system and administrator account privileges are NEVER
  // grantable inside Pastor Portal permissions.
  var FORBIDDEN_PERMISSIONS = [
    'financial_admin',
    'payment_verification',
    'withdrawals',
    'wallet_management',
    'system_settings',
    'admin_accounts',
    'manage_admins',
    'manage_billing',
    'role_admin'
  ];

  var ROLES = {
    pastor: {
      id: 'pastor',
      label: 'Pastor',
      hierarchyLevel: 'local_church',
      description: 'Leads an assigned local church or prayer centre and its congregation.',
      defaultPermissions: {
        manage_own_profile: true,
        manage_church: true,
        manage_congregation: true,
        register_members: true,
        manage_events: true,
        submit_sermons: true,
        submit_reports: true,
        manage_pastoral_care: true,
        communicate_hq: true,
        view_analytics: true,
        supervise_pastors: false
      }
    },
    senior_pastor: {
      id: 'senior_pastor',
      label: 'Senior Pastor',
      hierarchyLevel: 'local_church',
      description: 'Senior pastoral leader with full branch ministry and optional supervisory scope.',
      defaultPermissions: {
        manage_own_profile: true,
        manage_church: true,
        manage_congregation: true,
        register_members: true,
        manage_events: true,
        submit_sermons: true,
        submit_reports: true,
        manage_pastoral_care: true,
        communicate_hq: true,
        view_analytics: true,
        supervise_pastors: false
      }
    },
    country_supervisor: {
      id: 'country_supervisor',
      label: 'Country Pastor / Supervisor',
      hierarchyLevel: 'country_leadership',
      description: 'Oversees assigned districts, churches and pastors within a country or region.',
      defaultPermissions: {
        manage_own_profile: true,
        manage_church: true,
        manage_congregation: true,
        register_members: true,
        manage_events: true,
        submit_sermons: true,
        submit_reports: true,
        manage_pastoral_care: true,
        communicate_hq: true,
        view_analytics: true,
        supervise_pastors: true
      }
    },
    headquarters_leadership: {
      id: 'headquarters_leadership',
      label: 'Headquarters Leadership',
      hierarchyLevel: 'headquarters',
      description: 'Authorised headquarters leadership overseeing network-wide pastoral ministry.',
      defaultPermissions: {
        manage_own_profile: true,
        manage_church: true,
        manage_congregation: true,
        register_members: true,
        manage_events: true,
        submit_sermons: true,
        submit_reports: true,
        manage_pastoral_care: true,
        communicate_hq: true,
        view_analytics: true,
        supervise_pastors: true
      }
    }
  };

  var HIERARCHY_LEVELS = [
    { id: 'headquarters', label: 'Headquarters' },
    { id: 'country_leadership', label: 'Country Leadership' },
    { id: 'district_leadership', label: 'District Leadership' },
    { id: 'local_church', label: 'Local Church / Prayer Centre' }
  ];

  // Known ministry countries are listed first, never exclusively — admins can
  // enter any country, district or prayer centre dynamically.
  var KNOWN_COUNTRIES = ['Zambia', 'Eswatini', 'South Africa', 'Malawi', 'Ireland'];

  var REPORT_STATUSES = {
    draft: { id: 'draft', label: 'Draft', tone: 'muted' },
    submitted: { id: 'submitted', label: 'Submitted', tone: 'info' },
    under_review: { id: 'under_review', label: 'Under Review', tone: 'warn' },
    approved: { id: 'approved', label: 'Approved', tone: 'ok' },
    returned_for_revision: { id: 'returned_for_revision', label: 'Returned for Revision', tone: 'bad' }
  };

  var SUBMISSION_STATUSES = {
    pending: { id: 'pending', label: 'Pending Approval', tone: 'warn' },
    approved: { id: 'approved', label: 'Approved', tone: 'ok' },
    rejected: { id: 'rejected', label: 'Rejected', tone: 'bad' },
    returned_for_revision: { id: 'returned_for_revision', label: 'Returned for Revision', tone: 'bad' }
  };

  var DEFAULT_WORKFLOW = {
    requireApprovalFor: {
      profileChanges: true,
      churchLocations: true,
      sermons: true,
      announcements: true,
      events: true,
      monthlyReports: true,
      assignments: true
    },
    directPublishUids: []
  };

  function str(value) {
    return value == null ? '' : String(value).trim();
  }

  function slugOf(value) {
    var raw = str(value).toLowerCase();
    if (!raw) return '';
    // Strip common leading ministry titles so "Pastor Rabson Nkhata" -> "rabson-nkhata"
    var stripped = raw.replace(/^(?:senior\s+pastor|pastor|rev\.?|reverend|bishop|apostle|evangelist|elder|dr\.?)\s+/i, '');
    var slug = (stripped || raw)
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return slug;
  }

  function rawSlugOf(value) {
    return str(value).toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function sanitizePermissions(input, roleId) {
    var role = ROLES[roleId] || ROLES.pastor;
    var base = Object.assign({}, role.defaultPermissions);
    var out = {};
    var src = (input && typeof input === 'object') ? input : {};
    PERMISSION_KEYS.forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(src, key)) {
        out[key] = src[key] === true;
      } else {
        out[key] = base[key] === true;
      }
    });
    return out;
  }

  function defaultPermissionsForRole(roleId) {
    var role = ROLES[roleId] || ROLES.pastor;
    return Object.assign({}, role.defaultPermissions);
  }

  function normalizeAccount(raw, id) {
    raw = raw || {};
    var roleId = ROLES[str(raw.role)] ? str(raw.role) : 'pastor';
    var status = ACCOUNT_STATUSES[str(raw.status)] ? str(raw.status) : 'revoked';
    var permissions = sanitizePermissions(raw.permissions, roleId);
    var name = str(raw.displayName || raw.name || raw.fullName);
    var teamSlug = str(raw.teamSlug) || slugOf(name);
    return {
      uid: str(raw.uid || id),
      email: str(raw.email),
      displayName: name,
      phone: str(raw.phone),
      photoUrl: str(raw.photoUrl || raw.photoURL || raw.image),
      teamMemberId: str(raw.teamMemberId),
      teamSlug: teamSlug,
      position: str(raw.position || raw.title || ROLES[roleId].label),
      title: str(raw.title || raw.position || ROLES[roleId].label),
      role: roleId,
      roleLabel: ROLES[roleId].label,
      hierarchyLevel: str(raw.hierarchyLevel) || ROLES[roleId].hierarchyLevel,
      department: str(raw.department) || 'Pastoral Ministry',
      country: str(raw.country),
      district: str(raw.district),
      churchLocationId: str(raw.churchLocationId),
      churchLocationName: str(raw.churchLocationName),
      responsibilities: str(raw.responsibilities),
      favouriteScripture: str(raw.favouriteScripture || raw.scripture),
      bio: str(raw.bio || raw.description),
      dateJoined: str(raw.dateJoined),
      status: status,
      statusLabel: ACCOUNT_STATUSES[status].label,
      isActive: status === 'active',
      permissions: permissions,
      supervisedPastorUids: Array.isArray(raw.supervisedPastorUids) ? raw.supervisedPastorUids.filter(Boolean).map(str) : [],
      supervisedCountries: Array.isArray(raw.supervisedCountries) ? raw.supervisedCountries.filter(Boolean).map(str) : [],
      supervisedDistricts: Array.isArray(raw.supervisedDistricts) ? raw.supervisedDistricts.filter(Boolean).map(str) : [],
      lastLoginAt: raw.lastLoginAt || null,
      grantedBy: str(raw.grantedBy),
      grantedAt: raw.grantedAt || null,
      suspendedAt: raw.suspendedAt || null,
      suspendedReason: str(raw.suspendedReason),
      revokedAt: raw.revokedAt || null,
      revokedReason: str(raw.revokedReason),
      createdAt: raw.createdAt || null,
      updatedAt: raw.updatedAt || null
    };
  }

  function isActivePastor(account) {
    return !!(account && account.status === 'active');
  }

  function hasPermission(account, permissionKey) {
    if (!isActivePastor(account)) return false;
    if (FORBIDDEN_PERMISSIONS.indexOf(permissionKey) !== -1) return false;
    return !!(account.permissions && account.permissions[permissionKey] === true);
  }

  function canSupervise(supervisor, targetAccount) {
    if (!isActivePastor(supervisor) || !hasPermission(supervisor, 'supervise_pastors')) return false;
    if (!targetAccount) return false;
    if (supervisor.uid && targetAccount.uid === supervisor.uid) return true;
    if (supervisor.role === 'headquarters_leadership') return true;
    if (Array.isArray(supervisor.supervisedPastorUids) && supervisor.supervisedPastorUids.indexOf(targetAccount.uid) !== -1) return true;
    if (targetAccount.country && Array.isArray(supervisor.supervisedCountries) &&
      supervisor.supervisedCountries.some(function (c) { return c.toLowerCase() === targetAccount.country.toLowerCase(); })) {
      return true;
    }
    if (targetAccount.district && Array.isArray(supervisor.supervisedDistricts) &&
      supervisor.supervisedDistricts.some(function (d) { return d.toLowerCase() === targetAccount.district.toLowerCase(); })) {
      return true;
    }
    return false;
  }

  function canAccessChurchRecord(account, churchLocationId, targetPastorUid) {
    if (!isActivePastor(account)) return false;
    if (churchLocationId && account.churchLocationId === churchLocationId) return true;
    if (targetPastorUid && targetPastorUid === account.uid) return true;
    return false;
  }

  function validateGrantPayload(payload) {
    payload = payload || {};
    var errors = [];
    if (!str(payload.uid)) errors.push('Select an existing registered Prayer Dome user.');
    if (!str(payload.position || payload.title)) errors.push('Enter the pastor position or title.');
    if (!str(payload.country)) errors.push('Specify the assigned country.');
    if (!str(payload.churchLocationId) && !str(payload.churchLocationName)) {
      errors.push('Select or assign a church location.');
    }
    var role = str(payload.role || 'pastor');
    if (!ROLES[role]) errors.push('Choose a valid pastor role.');
    return { ok: errors.length === 0, errors: errors };
  }

  function validateReportPayload(payload) {
    payload = payload || {};
    var errors = [];
    var type = str(payload.reportType || 'weekly').toLowerCase();
    if (type !== 'weekly' && type !== 'monthly') errors.push('Report type must be weekly or monthly.');
    if (!str(payload.periodLabel || payload.periodStart)) errors.push('Enter the reporting period.');
    var attendance = Number(payload.attendance);
    if (!Number.isFinite(attendance) || attendance < 0) errors.push('Enter a valid attendance count.');
    var newMembers = Number(payload.newMembers || 0);
    var newVisitors = Number(payload.newVisitors || 0);
    if (!Number.isFinite(newMembers) || newMembers < 0) errors.push('New members count cannot be negative.');
    if (!Number.isFinite(newVisitors) || newVisitors < 0) errors.push('New visitors count cannot be negative.');
    var status = str(payload.status || 'submitted');
    if (['draft', 'submitted'].indexOf(status) === -1) {
      errors.push('Pastors can only save a report as draft or submit it for review.');
    }
    return { ok: errors.length === 0, errors: errors };
  }

  function validateCongregationPayload(payload) {
    payload = payload || {};
    var errors = [];
    if (!str(payload.fullName)) errors.push('Enter the member or visitor full name.');
    var type = str(payload.recordType || 'member').toLowerCase();
    if (type !== 'member' && type !== 'visitor') errors.push('Record type must be member or visitor.');
    return { ok: errors.length === 0, errors: errors };
  }

  function validateCarePayload(payload) {
    payload = payload || {};
    var errors = [];
    if (!str(payload.subjectName)) errors.push('Enter the person or family name.');
    if (!str(payload.summary)) errors.push('Enter a summary of the pastoral care activity.');
    return { ok: errors.length === 0, errors: errors };
  }

  function requiresApproval(workflowSettings, activityKey, pastorUid) {
    var wf = workflowSettings && workflowSettings.requireApprovalFor
      ? workflowSettings
      : DEFAULT_WORKFLOW;
    if (pastorUid && Array.isArray(wf.directPublishUids) && wf.directPublishUids.indexOf(pastorUid) !== -1) {
      return false;
    }
    return wf.requireApprovalFor[activityKey] !== false;
  }

  var api = {
    ACCOUNT_STATUSES: ACCOUNT_STATUSES,
    PERMISSIONS: PERMISSIONS,
    PERMISSION_KEYS: PERMISSION_KEYS,
    FORBIDDEN_PERMISSIONS: FORBIDDEN_PERMISSIONS,
    ROLES: ROLES,
    HIERARCHY_LEVELS: HIERARCHY_LEVELS,
    KNOWN_COUNTRIES: KNOWN_COUNTRIES,
    REPORT_STATUSES: REPORT_STATUSES,
    SUBMISSION_STATUSES: SUBMISSION_STATUSES,
    DEFAULT_WORKFLOW: DEFAULT_WORKFLOW,
    slugOf: slugOf,
    rawSlugOf: rawSlugOf,
    sanitizePermissions: sanitizePermissions,
    defaultPermissionsForRole: defaultPermissionsForRole,
    normalizeAccount: normalizeAccount,
    isActivePastor: isActivePastor,
    hasPermission: hasPermission,
    canSupervise: canSupervise,
    canAccessChurchRecord: canAccessChurchRecord,
    validateGrantPayload: validateGrantPayload,
    validateReportPayload: validateReportPayload,
    validateCongregationPayload: validateCongregationPayload,
    validateCarePayload: validateCarePayload,
    requiresApproval: requiresApproval
  };

  global.PDPastor = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
