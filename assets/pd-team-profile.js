/*!
 * Prayer Dome — Individual public team member profiles
 * ---------------------------------------------------------------------------
 * One source of truth for the /team/<slug> profile system:
 *
 *   • slugify()            the same algorithm as PDTeam.slugOf (kept in step)
 *   • resolveProfile()     exact slug, then a retired-slug redirect, no more
 *   • profileMeta()        title / description / canonical / OG image
 *   • renderDocument()     the complete HTML document (SSR shell)
 *   • renderProfileBody()  the profile card markup (browser + SSR)
 *   • bindShare()          Share Profile button: Web Share API, WhatsApp,
 *                          Facebook, X, email and copy-to-clipboard with an
 *                          on-screen confirmation
 *
 * Works in the browser (window.PDTeamProfile), in Vercel serverless functions
 * (module.exports) and under Node's vm for the test suite.
 *
 * Only fields that are approved for public visibility are rendered. Private
 * contact details, internal ids and admin-only fields never reach this file.
 */
(function (global) {
  'use strict';

  var SITE_ORIGIN = 'https://prayerdome.net';
  var SITE_NAME = 'Prayer Dome';
  var ORGANIZATION = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'Prayer Dome Ministry',
    url: SITE_ORIGIN,
    logo: SITE_ORIGIN + '/assets/logo.png'
  };
  var DEFAULT_IMAGE = SITE_ORIGIN + '/assets/og-image.png';
  /** Slugs are URL-safe, permanent and lowercase. */
  var SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
  var MAX_SLUGS = 25;

  function str(value) {
    return value == null ? '' : String(value);
  }

  function esc(value) {
    return str(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function oneLine(value, max) {
    var clean = str(value).replace(/\s+/g, ' ').trim();
    if (clean.length <= max) return clean;
    return clean.slice(0, max - 1).replace(/\s+\S*$/, '').trim() + '…';
  }

  /** "preaching_team" -> "Preaching Team" — display only, data is untouched. */
  function prettifyCategory(value) {
    var words = str(value).replace(/[-_]+/g, ' ').trim();
    if (!words) return '';
    return words.replace(/\b[a-z]/g, function (ch) { return ch.toUpperCase(); });
  }

  function numberOf(value, fallback) {
    var n = Number(value);
    return isFinite(n) ? n : fallback;
  }

  /**
   * "Pastor Senior Pastor Zacheus Simbaya" -> "zacheus-simbaya".
   * Kept byte-compatible with PDTeam.slugOf in assets/pd-team-store.js — the
   * test suite asserts the two agree on the built-in roster.
   */
  function slugify(name) {
    var raw = str(name).trim().toLowerCase();
    if (!raw) return '';
    var stripped = raw.replace(/^(?:senior\s+pastor|pastor|rev\.?|reverend|bishop|apostle|evangelist|elder|dr\.?)\s+/i, '');
    return (stripped || raw)
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function cleanSlugList(list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var v = str(list[i]).trim().toLowerCase();
      if (SLUG_RE.test(v) && out.indexOf(v) < 0) out.push(v);
      if (out.length >= MAX_SLUGS) break;
    }
    return out;
  }

  /**
   * Reduce any member record (live Firestore doc, built-in roster entry,
   * normalised admin record) to the public view model. Everything not listed
   * here is dropped — this is the privacy boundary of the profile page.
   */
  function toPublicProfile(member) {
    member = member || {};
    var status = str(member.status) || 'active';
    var name = str(member.name || member.fullName).trim();
    // Only the explicit publicEmail address, and only when the record says the
    // member approved publishing it. Never fall back to any other email field.
    var emailPublic = member.emailPublic === true && !!str(member.publicEmail);
    var publicEmail = emailPublic ? str(member.publicEmail) : '';
    var category = str(member.category);
    return {
      id: str(member.id),
      slug: SLUG_RE.test(str(member.slug).trim().toLowerCase()) ? str(member.slug).trim().toLowerCase() : slugify(name),
      name: name,
      title: str(member.displayTitle || member.title || member.position || member.role),
      role: str(member.role),
      department: str(member.department),
      category: category,
      categoryLabel: str(member.categoryLabel) || prettifyCategory(category),
      country: str(member.country || member.region),
      churchLocationName: str(member.churchLocationName),
      description: str(member.description || member.bio || member.biography),
      responsibilities: str(member.responsibilities || member.duties),
      scripture: str(member.scripture),
      image: str(member.image || member.photo || member.imageUrl),
      status: status,
      isMemorial: status === 'deceased',
      lateLabel: str(member.lateLabel) || 'Late',
      passedAt: status === 'deceased' ? str(member.passedAt || member.dateOfPassing) : '',
      memorialMessage: status === 'deceased' ? str(member.memorialMessage || member.memorialNote) : '',
      publicEmail: publicEmail,
      dateJoined: str(member.dateJoined),
      previousSlugs: cleanSlugList(member.previousSlugs),
      // Sorting only — never rendered, never serialised into the page.
      priority: numberOf(member.priority, numberOf(member.order, 999))
    };
  }

  function byPriority(a, b) {
    return (a.priority || 999) - (b.priority || 999) || a.name.localeCompare(b.name);
  }

  /**
   * Resolve a public slug against the roster. Returns one of:
   *   { kind: 'hit',      profile }
   *   { kind: 'redirect', profile }   — the slug is a retired URL of `profile`
   *   { kind: 'miss' }
   * Duplicate slugs (possible in legacy data) resolve deterministically:
   * lowest display priority, then alphabetical by name.
   */
  function resolveProfile(members, slug) {
    var wanted = str(slug).trim().toLowerCase();
    if (!SLUG_RE.test(wanted)) return { kind: 'miss' };
    var list = (members || [])
      .map(toPublicProfile)
      .filter(function (p) { return p.name && p.slug; });
    var hits = list.filter(function (p) { return p.slug === wanted; }).sort(byPriority);
    if (hits.length) return { kind: 'hit', profile: hits[0] };
    var retired = list.filter(function (p) { return p.previousSlugs.indexOf(wanted) >= 0; }).sort(byPriority);
    if (retired.length) return { kind: 'redirect', profile: retired[0] };
    return { kind: 'miss' };
  }

  function profileUrl(slug) {
    return SITE_ORIGIN + '/team/' + encodeURIComponent(slug);
  }

  function absoluteImage(image) {
    var value = str(image).trim();
    if (!value) return DEFAULT_IMAGE;
    try {
      var url = new URL(value, SITE_ORIGIN);
      if (url.protocol !== 'https:') return DEFAULT_IMAGE;
      return url.href;
    } catch (_e) {
      return DEFAULT_IMAGE;
    }
  }

  function firstAndLast(name) {
    var parts = str(name).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return { first: SITE_NAME, last: 'Team' };
    return { first: parts[0], last: parts.length > 1 ? parts[parts.length - 1] : '' };
  }

  function profileMeta(profile) {
    var p = profile;
    var who = p.title ? (p.name + ' — ' + p.title) : p.name;
    var title = who + ' | ' + SITE_NAME;
    var description = p.description
      ? oneLine(p.description, 200)
      : p.isMemorial
        ? ('In loving memory of ' + p.name + (p.title ? ', ' + p.title : '') + ' at Prayer Dome Ministry.')
        : (p.name + (p.title ? ' serves as ' + p.title : ' serves') + ' at Prayer Dome Ministry' + (p.country ? ' — ' + p.country : '') + '. Meet the team and join us in prayer.');
    var canonical = profileUrl(p.slug);
    var image = absoluteImage(p.image);
    var names = firstAndLast(p.name);
    return {
      title: title,
      description: oneLine(description, 220),
      canonical: canonical,
      url: canonical,
      image: image,
      imageAlt: 'Portrait of ' + p.name,
      type: 'profile',
      firstName: names.first,
      lastName: names.last,
      username: p.slug
    };
  }

  function shareLinks(meta) {
    var text = meta.title + ' — ' + meta.description;
    return {
      whatsapp: 'https://wa.me/?text=' + encodeURIComponent(meta.title + '\n' + meta.canonical),
      facebook: 'https://www.facebook.com/sharer/sharer.php?u=' + encodeURIComponent(meta.canonical),
      x: 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(oneLine(text, 180)) + '&url=' + encodeURIComponent(meta.canonical),
      email: 'mailto:?subject=' + encodeURIComponent(meta.title) + '&body=' + encodeURIComponent(meta.title + '\n' + meta.canonical)
    };
  }

  /* ------------------------------------------------------------------ */
  /* Markup                                                              */
  /* ------------------------------------------------------------------ */

  var PROFILE_CSS = [
    'html,body{overflow-x:hidden}',
    '*{box-sizing:border-box}',
    'body{margin:0;min-width:0;font-family:Inter,Arial,Helvetica,sans-serif;background:#eef3fb;color:#0f172a;-webkit-font-smoothing:antialiased}',
    'img,svg{max-width:100%}',
    // Slim brand bar — wraps rather than overflows on narrow phones
    '.pd-topbar-slim{position:sticky;top:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;background:rgba(255,255,255,.92);backdrop-filter:blur(10px);border-bottom:1px solid #e2e8f0}',
    '.pd-topbar-slim a.brand{display:flex;align-items:center;gap:8px;min-width:0;text-decoration:none;color:#0f172a}',
    '.pd-topbar-slim img{width:32px;height:32px;object-fit:contain;flex:0 0 auto}',
    '.pd-topbar-slim .brand-name{font-weight:800;letter-spacing:.16em;font-size:.7rem;color:#0A4D9B;white-space:nowrap}',
    '.pd-topbar-slim .brand-sub{display:block;font-size:.58rem;letter-spacing:.08em;color:#64748b;text-transform:uppercase;white-space:nowrap}',
    '.pd-topbar-slim .team-link{flex:0 0 auto;display:inline-flex;align-items:center;font-size:.74rem;font-weight:700;color:#0A4D9B;text-decoration:none;white-space:nowrap;padding:7px 12px;border-radius:999px;border:1px solid #cbd5e1;background:#fff}',
    '.pd-topbar-slim .team-link:hover{background:#0A4D9B;color:#fff;border-color:#0A4D9B}',
    // Page shell — compact, centred, never wider than the viewport
    '.pd-wrap{max-width:960px;margin:0 auto;padding:20px 14px 48px}',
    '.profile-grid{display:grid;grid-template-columns:minmax(0,320px) minmax(0,1fr);gap:20px;align-items:start}',
    '.profile-grid>*{min-width:0}',
    // Profile card
    '.profile-card{background:#fff;border:1px solid #e2e8f0;border-radius:20px;box-shadow:0 18px 44px -30px rgba(10,60,126,.45);overflow:hidden;min-width:0}',
    '.photo-wrap{position:relative;background:linear-gradient(160deg,#0A4D9B,#05204a);padding:22px 16px 16px;text-align:center}',
    '.photo{width:150px;height:150px;border-radius:50%;object-fit:cover;object-position:50% 18%;border:4px solid rgba(255,255,255,.9);box-shadow:0 14px 34px rgba(0,0,0,.35);margin:0 auto;display:block;background:#0a3d7a}',
    '.memorial-flag{display:inline-flex;align-items:center;gap:7px;margin-top:12px;font-size:.58rem;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:#8f7410;background:rgba(212,175,55,.92);border-radius:999px;padding:5px 12px;max-width:100%}',
    '.photo-initials{width:150px;height:150px;border-radius:50%;border:4px solid rgba(255,255,255,.9);background:#0a3d7a;color:#fff;display:flex;align-items:center;justify-content:center;font-size:2.6rem;font-weight:800;letter-spacing:.06em;margin:0 auto}',
    '.card-body{padding:16px 16px 18px;min-width:0}',
    '.profile-name{font-size:clamp(1.1rem,4.2vw,1.32rem);line-height:1.28;margin:0 0 4px;color:#0f172a;overflow-wrap:anywhere}',
    '.profile-title{font-size:.84rem;line-height:1.45;font-weight:700;color:#0A4D9B;margin:0 0 10px;overflow-wrap:anywhere}',
    '.facts{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 4px}',
    '.fact{display:inline-flex;align-items:center;gap:5px;max-width:100%;font-size:.66rem;line-height:1.35;color:#334155;background:#f1f5f9;border:1px solid #e2e8f0;border-radius:999px;padding:4px 9px;overflow-wrap:anywhere}',
    '.fact svg{width:13px;height:13px;flex:0 0 auto}',
    '.section{margin-top:14px}',
    '.section h2{font-size:.64rem;letter-spacing:.15em;text-transform:uppercase;color:#64748b;margin:0 0 5px;border-bottom:1px solid #e2e8f0;padding-bottom:5px}',
    '.section p{margin:0;font-size:.87rem;line-height:1.68;color:#1e293b;overflow-wrap:anywhere}',
    '.scripture{margin-top:14px;font-style:italic;color:#0A4D9B;background:rgba(212,175,55,.12);border-left:3px solid #d4af37;border-radius:8px;padding:9px 11px;font-size:.82rem;line-height:1.6;overflow-wrap:anywhere}',
    '.memorial-block{margin-top:14px;background:rgba(212,175,55,.1);border:1px solid rgba(212,175,55,.4);border-radius:12px;padding:11px 13px}',
    '.memorial-block strong{display:block;font-size:.58rem;letter-spacing:.15em;text-transform:uppercase;color:#8f7410;margin-bottom:4px}',
    '.memorial-block p{font-size:.83rem;line-height:1.65;color:#334155;margin:0;overflow-wrap:anywhere}',
    '.profile-email{display:inline-flex;align-items:center;gap:7px;margin-top:12px;font-size:.8rem;color:#0A4D9B;text-decoration:none;font-weight:700;overflow-wrap:anywhere;word-break:break-word}',
    '.profile-email svg{width:16px;height:16px;flex:0 0 auto}',
    // Share panel — compact, wraps, never overflows
    '.share-panel{background:#fff;border:1px solid #e2e8f0;border-radius:20px;padding:14px;box-shadow:0 18px 44px -32px rgba(10,60,126,.5);min-width:0}',
    '.share-title{font-size:.66rem;letter-spacing:.15em;text-transform:uppercase;color:#64748b;margin:0 0 10px}',
    '.url-row{display:flex;gap:6px;margin-bottom:12px;min-width:0}',
    '.url-field{flex:1 1 auto;min-width:0;font-size:.74rem;color:#334155;background:#f8fafc;border:1px solid #e2e8f0;border-radius:11px;padding:9px 11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.url-copy{flex:0 0 auto;display:inline-flex;align-items:center;gap:6px;border:none;border-radius:11px;background:#0A4D9B;color:#fff;font-weight:800;font-size:.75rem;min-height:38px;padding:0 13px;cursor:pointer}',
    '.url-copy svg{width:15px;height:15px}',
    '.url-copy:hover{background:#093f7f}',
    '.share-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(86px,1fr));gap:7px}',
    '.share-btn{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;min-width:0;min-height:56px;padding:8px 4px;border-radius:12px;border:1px solid #e2e8f0;background:#f8fafc;text-decoration:none;color:#0f172a;font-size:.65rem;font-weight:700;line-height:1.25;text-align:center;cursor:pointer;transition:transform .15s,box-shadow .15s}',
    '.share-btn:hover{transform:translateY(-2px);box-shadow:0 10px 22px -12px rgba(10,60,126,.5)}',
    '.share-btn svg{width:18px;height:18px;flex:0 0 auto}',
    '.share-native{background:#0A4D9B;border-color:#0A4D9B;color:#fff}',
    '.copy-confirm{display:none;align-items:center;gap:7px;margin:10px 0 0;font-size:.76rem;font-weight:700;color:#15803d}',
    '.copy-confirm svg{width:16px;height:16px}',
    '.copy-confirm.show{display:flex}',
    '.back-row{margin-top:16px;text-align:center}',
    '.back-row a{color:#0A4D9B;font-size:.78rem;font-weight:700;text-decoration:none}',
    '.back-row a:hover{text-decoration:underline}',
    // Not-found state
    '.notfound{max-width:480px;margin:0 auto;text-align:center;background:#fff;border:1px solid #e2e8f0;border-radius:20px;padding:32px 20px}',
    '.notfound h1{font-size:1.15rem;margin:6px 0 8px;overflow-wrap:anywhere}',
    '.notfound p{color:#475569;font-size:.88rem;line-height:1.6;margin:0 0 16px;overflow-wrap:anywhere}',
    '.notfound strong{overflow-wrap:anywhere;word-break:break-word}',
    '.notfound .team-link{display:inline-flex;align-items:center;color:#fff;background:#0A4D9B;font-size:.78rem;font-weight:800;text-decoration:none;border-radius:999px;padding:10px 20px}',
    // Responsive — single column on tablets/phones
    '@media (max-width:900px){',
      '.profile-grid{grid-template-columns:minmax(0,1fr);gap:16px}',
      '.pd-wrap{padding:16px 12px 40px}',
      '.photo-wrap{padding:20px 14px 14px}',
    '}',
    '@media (max-width:600px){',
      '.pd-topbar-slim{padding:7px 10px}',
      '.pd-topbar-slim .brand-sub{display:none}',
      '.pd-topbar-slim .team-link{font-size:.7rem;padding:6px 10px}',
      '.photo{width:132px;height:132px;border-width:4px}',
      '.photo-initials{width:132px;height:132px;font-size:2.2rem}',
      '.card-body{padding:14px 14px 16px}',
      '.share-panel{padding:12px}',
      '.url-row{margin-bottom:10px}',
      '.url-copy{min-height:36px;font-size:.72rem;padding:0 11px}',
      '.share-grid{grid-template-columns:repeat(auto-fit,minmax(72px,1fr));gap:6px}',
      '.share-btn{min-height:52px;font-size:.62rem}',
      '.section p{font-size:.85rem}',
    '}',
    '@media (max-width:360px){',
      '.pd-wrap{padding:12px 8px 32px}',
      '.share-grid{grid-template-columns:repeat(3,minmax(0,1fr))}',
      '.url-row{flex-direction:column;gap:8px}',
      '.url-copy{width:100%;justify-content:center}',
    '}',
    '@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}'
  ].join('\n');

  function iconSvg(name) {
    // Minimal inline icons (no dependency on the site icon font for SSR/fallback)
    var paths = {
      share: '<path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7"/><path d="M12 3v13"/><path d="m7 8 5-5 5 5"/>',
      whatsapp: '<path d="M12 3a9 9 0 0 0-7.8 13.5L3 21l4.7-1.2A9 9 0 1 0 12 3z"/>',
      facebook: '<path d="M15 8h2V4h-2a4 4 0 0 0-4 4v2H8v4h3v6h4v-6h3l1-4h-4V8a1 1 0 0 1 1-1z"/>',
      x: '<path d="M4 4l16 16M20 4L4 20"/>',
      mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
      copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
      check: '<path d="m5 12 5 5L20 6"/>',
      pin: '<path d="M12 21s7-5.3 7-11a7 7 0 1 0-14 0c0 5.7 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>',
      building: '<path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16"/><path d="M2 21h20"/><path d="M9 7h2M9 11h2M9 15h2M13 7h0M13 11h0M13 15h0"/>',
      briefcase: '<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M9 8V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/>',
      book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19a2 2 0 0 1 2-2h13"/>',
      heart: '<path d="M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.5-7 10-7 10z"/>'
    };
    var d = paths[name] || paths.share;
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  }

  function initialsOf(name) {
    var parts = str(name).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'PD';
    var first = parts[0].charAt(0);
    var last = parts.length > 1 ? parts[parts.length - 1].charAt(0) : '';
    return (first + last).toUpperCase().replace(/[^A-Z0-9]/g, '') || 'PD';
  }

  function renderFacts(p) {
    var facts = [];
    if (p.department) facts.push('<span class="fact">' + iconSvg('briefcase') + esc(p.department) + '</span>');
    if (p.churchLocationName) facts.push('<span class="fact">' + iconSvg('building') + esc(p.churchLocationName) + '</span>');
    if (p.country) facts.push('<span class="fact">' + iconSvg('pin') + esc(p.country) + '</span>');
    if (p.categoryLabel || p.category) facts.push('<span class="fact">' + esc(p.categoryLabel || p.category) + '</span>');
    return facts.length ? '<div class="facts">' + facts.join('') + '</div>' : '';
  }

  function renderPhoto(p) {
    if (p.image && /^https:\/\//i.test(p.image)) {
      return '<img class="photo" src="' + esc(p.image) + '" alt="Portrait of ' + esc(p.name) + '" width="168" height="168" onerror="this.onerror=null;this.style.display=&quot;none&quot;;this.nextElementSibling.style.display=&quot;flex&quot;">' +
        '<div class="photo-initials" style="display:none" aria-hidden="true">' + esc(initialsOf(p.name)) + '</div>';
    }
    return '<div class="photo-initials" aria-hidden="true">' + esc(initialsOf(p.name)) + '</div>';
  }

  function renderSharePanel(meta) {
    var links = shareLinks(meta);
    var safeTitle = esc(meta.title);
    return (
      '<aside class="share-panel" aria-label="Share this profile">' +
        '<h2 class="share-title">Share this profile</h2>' +
        '<div class="url-row">' +
          '<div class="url-field" title="' + esc(meta.canonical) + '">' + esc(meta.canonical) + '</div>' +
          '<button type="button" class="url-copy" data-share="copy" data-url="' + esc(meta.canonical) + '">' + iconSvg('copy') + ' Copy</button>' +
        '</div>' +
        '<div class="share-grid">' +
          '<button type="button" class="share-btn share-native" data-share="native" data-url="' + esc(meta.canonical) + '" data-title="' + safeTitle + '">' + iconSvg('share') + '<span>Share</span></button>' +
          '<a class="share-btn" href="' + esc(links.whatsapp) + '" target="_blank" rel="noopener noreferrer">' + iconSvg('whatsapp') + '<span>WhatsApp</span></a>' +
          '<a class="share-btn" href="' + esc(links.facebook) + '" target="_blank" rel="noopener noreferrer">' + iconSvg('facebook') + '<span>Facebook</span></a>' +
          '<a class="share-btn" href="' + esc(links.x) + '" target="_blank" rel="noopener noreferrer">' + iconSvg('x') + '<span>X</span></a>' +
          '<a class="share-btn" href="' + esc(links.email) + '">' + iconSvg('mail') + '<span>Email</span></a>' +
        '</div>' +
        '<p class="copy-confirm" data-copy-confirm role="status" aria-live="polite">' + iconSvg('check') + ' Profile link copied to clipboard.</p>' +
      '</aside>'
    );
  }

  function renderProfileBody(profile) {
    var p = profile;
    var meta = profileMeta(p);
    var parts = [];
    parts.push('<header class="pd-topbar-slim">');
    parts.push('<a class="brand" href="/team" aria-label="Prayer Dome — Team">');
    parts.push('<img src="/assets/logo.png" alt="Prayer Dome" width="34" height="34">');
    parts.push('<span><span class="brand-name">PRAYER DOME</span><br><span class="brand-sub">Team Profile</span></span>');
    parts.push('</a>');
    parts.push('<a class="team-link" href="/team">← Full team</a>');
    parts.push('</header>');
    parts.push('<main class="pd-wrap">');
    parts.push('<div class="profile-grid">');
    parts.push('<article class="profile-card">');
    parts.push('<div class="photo-wrap">');
    parts.push(renderPhoto(p));
    if (p.isMemorial) {
      parts.push('<span class="memorial-flag">' + iconSvg('heart') + ' In Loving Memory</span>');
    }
    parts.push('</div>');
    parts.push('<div class="card-body">');
    parts.push('<h1 class="profile-name">' + esc(p.name) + '</h1>');
    if (p.title) parts.push('<p class="profile-title">' + esc(p.title) + '</p>');
    parts.push(renderFacts(p));
    if (p.description) {
      parts.push('<section class="section"><h2>About</h2><p>' + esc(p.description) + '</p></section>');
    }
    if (p.responsibilities) {
      parts.push('<section class="section"><h2>Ministry responsibilities</h2><p>' + esc(p.responsibilities) + '</p></section>');
    }
    if (p.scripture) {
      parts.push('<p class="scripture">“' + esc(p.scripture) + '”</p>');
    }
    if (p.isMemorial && p.memorialMessage) {
      parts.push('<div class="memorial-block"><strong>' + esc(p.lateLabel || 'In loving memory') + '</strong><p>' + esc(p.memorialMessage) + '</p></div>');
    }
    if (p.publicEmail) {
      parts.push('<a class="profile-email" href="mailto:' + esc(p.publicEmail) + '">' + iconSvg('mail') + ' ' + esc(p.publicEmail) + '</a>');
    }
    parts.push('</div>');
    parts.push('</article>');
    parts.push(renderSharePanel(meta));
    parts.push('</div>');
    parts.push('<p class="back-row"><a href="/team">Meet the rest of the Prayer Dome team →</a></p>');
    parts.push('</main>');
    return parts.join('\n');
  }

  function jsonLdPerson(profile, meta) {
    var person = {
      '@context': 'https://schema.org',
      '@type': 'Person',
      name: profile.name,
      url: meta.canonical,
      image: meta.image,
      worksFor: ORGANIZATION
    };
    if (profile.title || profile.role) person.jobTitle = profile.title || profile.role;
    if (profile.description) person.description = oneLine(profile.description, 300);
    if (profile.country) person.nationality = profile.country;
    return JSON.stringify(person).replace(/</g, '\\u003c');
  }

  function metaTags(meta, profile) {
    var t = esc(meta.title);
    var d = esc(meta.description);
    var img = esc(meta.image);
    var url = esc(meta.canonical);
    var alt = esc(meta.imageAlt);
    return [
      '<title>' + t + '</title>',
      '<meta name="description" content="' + d + '">',
      '<link rel="canonical" href="' + url + '">',
      '<meta property="og:type" content="profile">',
      '<meta property="og:site_name" content="' + SITE_NAME + '">',
      '<meta property="og:title" content="' + t + '">',
      '<meta property="og:description" content="' + d + '">',
      '<meta property="og:url" content="' + url + '">',
      '<meta property="og:image" content="' + img + '">',
      '<meta property="og:image:secure_url" content="' + img + '">',
      '<meta property="og:image:alt" content="' + alt + '">',
      '<meta property="og:locale" content="en_US">',
      '<meta property="profile:first_name" content="' + esc(meta.firstName) + '">',
      '<meta property="profile:last_name" content="' + esc(meta.lastName) + '">',
      '<meta property="profile:username" content="' + esc(meta.username) + '">',
      '<meta name="twitter:card" content="summary_large_image">',
      '<meta name="twitter:site" content="@prayerdome">',
      '<meta name="twitter:title" content="' + t + '">',
      '<meta name="twitter:description" content="' + d + '">',
      '<meta name="twitter:image" content="' + img + '">',
      '<meta name="twitter:image:alt" content="' + alt + '">',
      '<meta name="theme-color" content="#0A4D9B">',
      '<link rel="icon" type="image/png" href="/assets/logo.png">',
      '<link rel="apple-touch-icon" href="/assets/logo.png">',
      '<script type="application/ld+json">' + jsonLdPerson(profile, meta) + '</script>'
    ].join('\n  ');
  }

  function renderDocument(profile) {
    var meta = profileMeta(profile);
    return '<!DOCTYPE html>\n' +
      '<html lang="en">\n<head>\n  <meta charset="utf-8">\n' +
      '  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n' +
      '  ' + metaTags(meta, profile) + '\n' +
      '  <style>\n' + PROFILE_CSS + '\n  </style>\n' +
      '</head>\n<body>\n' +
      renderProfileBody(profile) + '\n' +
      '<script src="/assets/pd-team-profile.js"></script>\n' +
      '<script>window.PDTeamProfile && window.PDTeamProfile.bindShare(document);</script>\n' +
      '</body>\n</html>';
  }

  function renderNotFound(requestedSlug) {
    var wanted = esc(oneLine(str(requestedSlug), 80));
    return '<!DOCTYPE html>\n' +
      '<html lang="en">\n<head>\n  <meta charset="utf-8">\n' +
      '  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n' +
      '  <title>Profile not found | ' + SITE_NAME + '</title>\n' +
      '  <meta name="description" content="This Prayer Dome team profile is not published or does not exist. Meet the current team instead.">\n' +
      '  <meta name="robots" content="noindex">\n' +
      '  <link rel="canonical" href="' + SITE_ORIGIN + '/team">\n' +
      '  <meta name="theme-color" content="#0A4D9B">\n' +
      '  <link rel="icon" type="image/png" href="/assets/logo.png">\n' +
      '  <style>\n' + PROFILE_CSS + '\n  </style>\n' +
      '</head>\n<body>\n' +
      '  <main class="pd-wrap"><div class="notfound">' +
        '<img src="/assets/logo.png" alt="Prayer Dome" width="72" height="72" style="margin:0 auto 8px">' +
        '<h1>We could not find that profile</h1>' +
        '<p>' + (wanted ? 'The address <strong>/team/' + wanted + '</strong> does not match a published team profile. ' : '') +
          'The profile may be unpublished, or the link may have changed.</p>' +
        '<a class="team-link" style="display:inline-block" href="/team">Meet the Prayer Dome team</a>' +
      '</div></main>\n' +
      '</body>\n</html>';
  }

  /* ------------------------------------------------------------------ */
  /* Sharing behaviour (browser only)                                    */
  /* ------------------------------------------------------------------ */

  function copyText(text, done) {
    var value = str(text);
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(done, function () { legacyCopy(value); done(); });
      return;
    }
    legacyCopy(value);
    done();
  }

  function legacyCopy(value) {
    if (typeof document === 'undefined') return;
    var area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); } catch (_e) { /* clipboard unavailable */ }
    document.body.removeChild(area);
  }

  function bindShare(root) {
    var scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope || scope.__pdTeamProfileBound) return;
    scope.__pdTeamProfileBound = true;
    scope.addEventListener('click', function (event) {
      var trigger = event.target && event.target.closest ? event.target.closest('[data-share]') : null;
      if (!trigger) return;
      var kind = trigger.getAttribute('data-share');
      var url = trigger.getAttribute('data-url') || (typeof window !== 'undefined' ? window.location.href : '');
      var title = trigger.getAttribute('data-title') || (typeof document !== 'undefined' ? document.title : SITE_NAME);
      if (kind === 'native') {
        if (typeof navigator !== 'undefined' && navigator.share) {
          navigator.share({ title: title, text: title, url: url }).catch(function () { /* user dismissed */ });
          return;
        }
        copyText(url, function () { showCopied(scope); });
        return;
      }
      if (kind === 'copy') {
        copyText(url, function () { showCopied(scope); });
      }
    });
  }

  function showCopied(scope) {
    var el = scope.querySelector('[data-copy-confirm]');
    if (!el) return;
    el.classList.add('show');
    if (showCopied._timer) clearTimeout(showCopied._timer);
    showCopied._timer = setTimeout(function () { el.classList.remove('show'); }, 2600);
  }

  var api = {
    SITE_ORIGIN: SITE_ORIGIN,
    SLUG_RE: SLUG_RE,
    PROFILE_CSS: PROFILE_CSS,
    slugify: slugify,
    cleanSlugList: cleanSlugList,
    toPublicProfile: toPublicProfile,
    resolveProfile: resolveProfile,
    profileUrl: profileUrl,
    profileMeta: profileMeta,
    shareLinks: shareLinks,
    renderDocument: renderDocument,
    renderProfileBody: renderProfileBody,
    renderNotFound: renderNotFound,
    renderSharePanel: renderSharePanel,
    bindShare: bindShare
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.PDTeamProfile = api;
})(typeof window !== 'undefined' ? window : globalThis);
