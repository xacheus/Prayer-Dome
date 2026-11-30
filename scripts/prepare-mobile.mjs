import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFile, readFile } from 'node:fs/promises';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = path.join(repoRoot, 'mobile', 'www');

// The website is intentionally kept at the repository root because Firebase and
// Vercel serve it directly. Capacitor gets a clean, generated copy so the
// Android project never bundles server-only files or its own build directory.
const excludedDirectories = new Set([
  '.git',
  '.github',
  '.idea',
  '.next',
  '.vercel',
  'ci',
  'dist',
  'android',
  'api',
  'docs',
  'functions',
  'mobile',
  'node_modules',
  'scripts',
  'seo',
  'tests'
]);

const excludedFiles = new Set([
  '.gitignore',
  'CODEMAGIC.md',
  'codemagic.yaml',
  'BRAND-AND-CONTENT.md',
  'ICON-SYSTEM-REPORT.md',
  'README.md',
  'UPGRADE-NOTES.md',
  'capacitor.config.json',
  'package.json',
  'package-lock.json',
  'vercel.json',
  'firebase.json',
  'functions_index.js'
]);

await rm(outputDir, { recursive: true, force: true });
await mkdir(outputDir, { recursive: true });

// Individual public team profiles, one static shell per built-in member:
// /team/<slug>.html. Older Android builds rewrite clean /team/<slug> links to
// /team/<slug>.html (see MainActivity/resolveNativePath history) — this makes
// that address resolve instead of 404. Each shell redirects into the shared
// profile page, so the profile itself is never a stale snapshot. Slugs use the
// exact PDPastor.slugOf algorithm, plus any retired previousSlugs.
try {
  const dataSource = await readFile(path.join(repoRoot, 'assets', 'pd-team-data.js'), 'utf8');
  const match = /var\s+TEAM\s*=\s*(\[[\s\S]*?\]);/.exec(dataSource);
  const roster = match ? JSON.parse(match[1]) : [];
  // The module attaches itself to globalThis when `module` is absent (ESM import).
  await import(pathToFileURL(path.join(repoRoot, 'assets', 'pd-pastor-model.js')).href);
  const slugOf = (globalThis.PDPastor && globalThis.PDPastor.slugOf) || ((n) => String(n || '').toLowerCase().replace(/^\s+|\s+$/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''));
  const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
  const canonicalSlug = (member) => {
    const explicit = String(member.slug || '').trim().toLowerCase();
    return SLUG_RE.test(explicit) ? explicit : slugOf(member.name || member.fullName || '');
  };
  const seen = new Set();
  const teamDir = path.join(outputDir, 'team');
  await mkdir(teamDir, { recursive: true });
  let written = 0;
  const writeShell = async (slug) => {
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    await writeFile(
      path.join(teamDir, `${slug}.html`),
      `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<title>Prayer Dome Team Profile</title>\n<meta name="robots" content="noindex">\n<link rel="icon" type="image/png" href="/assets/logo.png">\n<link rel="canonical" href="/team/${slug}">\n<script>window.location.replace('/team-profile.html?slug=${encodeURIComponent(slug)}');</script>\n<meta http-equiv="refresh" content="0;url=/team-profile.html?slug=${slug}">\n</head>\n<body>\n<p style="font-family:Arial,sans-serif;text-align:center;padding:48px 16px;">Open the <a href="/team-profile.html?slug=${slug}">Prayer Dome profile</a>.</p>\n</body>\n</html>\n`,
      'utf8'
    );
    written += 1;
  };
  for (const member of roster) {
    if (!member || member.archived) continue;
    const slug = canonicalSlug(member);
    await writeShell(slug);
    const previous = Array.isArray(member.previousSlugs) ? member.previousSlugs : [];
    for (const retired of previous) {
      const s = String(retired || '').trim().toLowerCase();
      if (SLUG_RE.test(s)) await writeShell(s);
    }
  }
  console.log(`Generated ${written} static team profile shells in mobile/www/team/.`);
} catch (error) {
  console.warn('Static team profile shells were not generated:', error && error.message);
}

async function copyEntry(name) {
  if (excludedFiles.has(name) || excludedDirectories.has(name)) return;
  await cp(path.join(repoRoot, name), path.join(outputDir, name), {
    recursive: true,
    force: true,
    dereference: true
  });
}

const entries = await readdir(repoRoot, { withFileTypes: true });
for (const entry of entries) {
  await copyEntry(entry.name);
}

console.log(`Prepared ${outputDir.replace(`${repoRoot}${path.sep}`, '')} from the web source.`);
