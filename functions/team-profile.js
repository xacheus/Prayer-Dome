'use strict';

/**
 * Prayer Dome — /team/<slug> individual public profiles (server-rendered)
 * ---------------------------------------------------------------------------
 * Renders a published team member's public profile as a complete HTML document
 * with unique title/description, canonical URL, Open Graph + Twitter tags and
 * JSON-LD — the tags social crawlers see before any JavaScript runs.
 *
 *   GET /team/pastor-example?slug=optional-override  (routed by vercel.json
 *   rewrite /team/:slug -> /api/team-profile?slug=:slug)
 *
 * Data comes from the live Firestore `teamMembers` collection (published ==
 * true, the same predicate the public page uses). When Firestore is
 * unreachable the offline built-in roster serves the page so the URL never
 * breaks — the same fallback the /team page uses.
 *
 * Privacy boundary: only published, public-safe fields are rendered. Private
 * contact details live in `teamMemberContacts` and are never fetched here.
 *
 * Unpublished or unknown slugs -> 404 with X-Robots-Tag: noindex.
 * A slug that was retired after an administrator changed it -> 301 redirect to
 * the current canonical URL (stored on the record as `previousSlugs`).
 */

const PDTeamProfile = require('../assets/pd-team-profile.js');
// Static require so the built-in roster is bundled with the function by the
// Vercel file tracer (a dynamic fs read would silently vanish in production).
const PDTeamData = require('../assets/pd-team-data.js');
// NOTE: the renderer (assets/pd-team-profile.js) is required statically at
// the top of this file, so the tracer bundles both assets automatically.

const SITE_ORIGIN = 'https://prayerdome.net';
const SLUGSAFE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const PROJECT_ID = 'prayer-dome';
const API_KEY = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyCxvql0r_aeerphxTA0UUedRppdBxGf7wo';
const FIRESTORE_ROOT = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

function parseFirestoreValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(parseFirestoreValue);
  if ('mapValue' in v) {
    const out = {};
    const fields = v.mapValue.fields || {};
    for (const [key, value] of Object.entries(fields)) out[key] = parseFirestoreValue(value);
    return out;
  }
  return null;
}

function parseFirestoreDocument(doc) {
  if (!doc || !doc.fields) return null;
  const out = {};
  for (const [key, value] of Object.entries(doc.fields)) out[key] = parseFirestoreValue(value);
  if (!out.id && doc.name) out.id = doc.name.split('/').pop();
  return out;
}

async function fetchJson(url, options, timeoutMs) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs || 8000) : null;
  try {
    const response = await fetch(url, Object.assign({ signal: controller ? controller.signal : undefined }, options || {}));
    if (!response.ok) return null;
    return await response.json();
  } catch (_e) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Published profiles, straight from Firestore. The query is constrained to
 * `published == true`, mirroring the security rules (visitors may only read
 * published documents) and the team page. Never throws.
 */
async function getLiveRoster() {
  if (!global.fetch) return null;
  const body = {
    structuredQuery: {
      from: [{ collectionId: 'teamMembers' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'published' },
          op: 'EQUAL',
          value: { booleanValue: true }
        }
      },
      limit: 500
    }
  };
  const payload = await fetchJson(
    `${FIRESTORE_ROOT}:runQuery?key=${API_KEY}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body)
    },
    8000
  );
  if (!Array.isArray(payload)) return null;
  const members = [];
  for (const entry of payload) {
    const parsed = parseFirestoreDocument(entry && entry.document);
    if (parsed && parsed.name && parsed.published !== false) members.push(parsed);
  }
  return members;
}

/** Offline fallback: the same built-in roster the static pages render. */
let builtInRoster;
function getBuiltInRoster() {
  if (builtInRoster) return builtInRoster;
  const raw = Array.isArray(PDTeamData.TEAM) ? PDTeamData.TEAM : [];
  builtInRoster = raw.map((member) => Object.assign({}, member));
  return builtInRoster;
}

/**
 * Slug from ?slug=… or from the rewritten /team/<slug> path.
 * A trailing ".html" is stripped: the Android shell used to rewrite clean
 * /team/<slug> links to /team/<slug>.html, and those mangled addresses must
 * canonicalise onto the clean URL, never 404.
 */
function requestSlug(req) {
  const stripHtml = (value) => String(value || '').replace(/\.html$/i, '');
  const query = (req && req.query) || {};
  let slug = stripHtml(String(query.slug || '').trim().toLowerCase());
  if (slug) return slug;
  const url = String((req && (req.originalUrl || req.url)) || '').split('?')[0];
  const match = /^\/team\/([^/?#]+)/i.exec(url);
  if (match) {
    try { slug = stripHtml(decodeURIComponent(match[1]).trim().toLowerCase()); } catch (_e) { slug = stripHtml(String(match[1]).trim().toLowerCase()); }
  }
  return slug;
}

/** True when the request address carried a ".html" suffix (mangled legacy link). */
function wantsHtmlRedirect(req) {
  const query = (req && req.query) || {};
  const qSlug = String(query.slug || '').trim().toLowerCase();
  if (qSlug) return /\.html$/i.test(qSlug);
  const url = String((req && (req.originalUrl || req.url)) || '').split('?')[0];
  const match = /^\/team\/([^/?#]+)/i.exec(url);
  if (!match) return false;
  try { return /\.html$/i.test(decodeURIComponent(match[1])); } catch (_e) { return /\.html$/i.test(match[1]); }
}

function send(res, status, html, headers) {
  const out = Object.assign({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=0, s-maxage=120, stale-while-revalidate=600'
  }, headers || {});
  if (res && res.setHeader) {
    for (const key of Object.keys(out)) res.setHeader(key, out[key]);
    if (res.status) return res.status(status).send(html);
    res.statusCode = status;
    return res.end(html);
  }
  res.writeHead(status, out);
  return res.end(html);
}

async function handler(req, res) {
  const slug = requestSlug(req);
  const wanted = String(slug || '').toLowerCase();

  // Mangled legacy address (…/team/<slug>.html) — canonicalise, don't render.
  if (wantsHtmlRedirect(req) && wanted && SLUGSAFE.test(wanted)) {
    const target = `${SITE_ORIGIN}/team/${encodeURIComponent(wanted)}`;
    return send(res, 301, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Moved permanently</title><link rel="canonical" href="${target}"><meta http-equiv="refresh" content="0;url=${target}"></head><body><p>This profile lives at <a href="${target}">${target}</a></p></body></html>`, {
      Location: target,
      'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=3600'
    });
  }

  // Live data first; offline built-in roster when Firestore is unavailable.
  let members = await getLiveRoster();
  let live = true;
  if (!Array.isArray(members)) {
    members = getBuiltInRoster();
    live = false;
  }
  const normalised = (members || []).filter(Boolean);
  const resolved = PDTeamProfile.resolveProfile(normalised, wanted);

  if (resolved.kind === 'redirect' && resolved.profile && resolved.profile.slug) {
    const target = `${SITE_ORIGIN}/team/${encodeURIComponent(resolved.profile.slug)}`;
    return send(res, 301, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Moved permanently</title><link rel="canonical" href="${target}"><meta http-equiv="refresh" content="0;url=${target}"></head><body><p>This profile has a new address: <a href="${target}">${target}</a></p></body></html>`, {
      Location: target,
      'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=3600'
    });
  }

  if (resolved.kind !== 'hit' || !resolved.profile) {
    return send(res, 404, PDTeamProfile.renderNotFound(wanted), {
      'Cache-Control': 'public, max-age=0, s-maxage=60',
      'X-Robots-Tag': 'noindex'
    });
  }

  const profile = resolved.profile;
  const html = PDTeamProfile.renderDocument(profile);
  return send(res, 200, html, live
    ? { 'X-Robots-Tag': 'index, follow' }
    : { 'X-Prayer-Dome-Profile-Source': 'builtin', 'X-Robots-Tag': 'index, follow' });
}

module.exports = handler;
module.exports.handler = handler;
module.exports._internals = { requestSlug, wantsHtmlRedirect, parseFirestoreDocument, getBuiltInRoster, getLiveRoster };
