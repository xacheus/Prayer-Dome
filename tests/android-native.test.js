/*
 * Android parity contract — the native integrations that let the packaged
 * Prayer Dome app deliver the same functionality as the website.
 *
 * Every assertion here covers a capability that silently dies in a stock
 * Android WebView (no download manager for blob: links, no popup windows,
 * no window.print, no Web Share API, no PDF renderer) or a configuration
 * that only exists to keep a feature alive inside the app (Google sign-in
 * hosts in allowNavigation, foreground push presentation, the PdTools
 * plugin registration). They are file-contract checks: they fail when the
 * wiring disappears, before anyone has to discover the regression on a
 * device.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

let passed = 0;
function t(name, ok, detail = '') {
  if (ok) { passed += 1; console.log('PASS  ' + name); }
  else { console.error('FAIL  ' + name + (detail ? '  ' + detail : '')); process.exitCode = 1; }
}

const cap = JSON.parse(read('capacitor.config.json'));
const allowNav = cap.server && cap.server.allowNavigation || [];
const manifest = read('android/app/src/main/AndroidManifest.xml');
const mainActivity = read('android/app/src/main/java/net/prayerdome/app/MainActivity.java');
const tools = read('android/app/src/main/java/net/prayerdome/app/PdToolsPlugin.java');
const app = read('assets/pd-app.js');
const account = read('account.html');
const prayer = read('prayer.html');
const widgets = read('widgets.html');
const strings = read('android/app/src/main/res/values/strings.xml');
const assetLinks = read('.well-known/assetlinks.json');

/* -------------------------------------------------- identity is untouched */
t('Capacitor keeps the official app identity',
  cap.appId === 'net.prayerdome.app' && cap.appName === 'Prayer Dome');
t('Android strings keep the official application name',
  strings.includes('<string name="app_name">Prayer Dome</string>'));
t('assetlinks.json still delegates to net.prayerdome.app',
  assetLinks.includes('"package_name": "net.prayerdome.app"'));
t('webDir still points at the generated mobile bundle',
  cap.webDir === 'mobile/www');

/* ------------------------------------------- WebView navigation allow-list */
t('prayerdome.net stays inside the WebView (App Links / in-app pages)',
  allowNav.includes('prayerdome.net') && allowNav.includes('www.prayerdome.net') &&
  allowNav.includes('*.prayerdome.net'));
t('Google sign-in hosts are allowed so redirect sign-in works in-app',
  allowNav.includes('accounts.google.com') && allowNav.includes('prayer-dome.firebaseapp.com'),
  'signInWithRedirect leaves the WebView for these two hosts only');
t('Firebase auth handler host matches the authDomain in firebaseConfig',
  allowNav.includes('prayer-dome.firebaseapp.com') &&
  account.includes('authDomain: "prayer-dome.firebaseapp.com"'));

/* ---------------------------------------------------------- push parity */
t('foreground pushes draw a system notification (presentationOptions)',
  !!(cap.plugins && cap.plugins.PushNotifications &&
    Array.isArray(cap.plugins.PushNotifications.presentationOptions) &&
    cap.plugins.PushNotifications.presentationOptions.includes('alert')),
  'without it a foreground push only reaches the in-app bell');
t('manifest declares the Android 13 notification permission',
  manifest.includes('android.permission.POST_NOTIFICATIONS'));
t('manifest declares camera + microphone for the live control room',
  manifest.includes('android.permission.CAMERA') &&
  manifest.includes('android.permission.RECORD_AUDIO'));
t('manifest declares storage for legacy-download devices (maxSdk 29)',
  /WRITE_EXTERNAL_STORAGE[^>]*maxSdkVersion="29"/.test(manifest));

/* ------------------------------------------------------------ PdTools */
t('MainActivity registers the PdTools plugin next to VerseWidget',
  mainActivity.includes('registerPlugin(PdToolsPlugin.class)') &&
  mainActivity.includes('registerPlugin(VerseWidgetPlugin.class)'));
t('PdTools is declared with the Capacitor plugin annotation',
  /@CapacitorPlugin\(\s*name = "PdTools"/.test(tools));
t('PdTools can save blob/data downloads into Downloads',
  tools.includes('public void saveDownload(') &&
  tools.includes('public void downloadUrl(') &&
  tools.includes('MediaStore.Downloads'));
t('PdTools asks for the legacy storage permission through Capacitor',
  tools.includes('requestPermissionForAliases') &&
  tools.includes('@PermissionCallback') &&
  tools.includes('afterWriteStoragePermission'));
t('PdTools opens documents the WebView cannot render',
  tools.includes('public void openFile(') &&
  tools.includes('FileProvider.getUriForFile') &&
  tools.includes('getAssets().open("public"'));
t('PdTools routes printing through Android\'s print framework',
  tools.includes('public void printCurrent(') &&
  tools.includes('createPrintDocumentAdapter') &&
  tools.includes('PrintManager'));
t('PdTools renders popup content in a native preview dialog',
  tools.includes('public void showHtml(') &&
  tools.includes('public void printDialog(') &&
  tools.includes('public void closeDialog(') &&
  tools.includes('new Dialog('));
t('PdTools rewrites window.print() inside popup documents',
  tools.includes('window\\\\.print\\\\s*\\\\(\\\\s*\\\\)') &&
  tools.includes('PdNativePrint'));
t('PdTools exposes the device share sheet (text + file)',
  tools.includes('public void shareText(') &&
  tools.includes('public void shareFile(') &&
  tools.includes('Intent.createChooser'));

/* ------------------------------------------------------- pd-app.js glue */
t('window.open is replaced inside the packaged app',
  app.includes('installNativeWindowOpen') && app.includes('printableWindow'));
t('the printable proxy feeds the native preview dialog',
  app.includes('tools.showHtml') && app.includes('tools.printDialog') &&
  app.includes('tools.closeDialog'));
t('window.print() is routed to the native print framework',
  app.includes('installNativePrint') && app.includes('tools.printCurrent'));
t('programmatic download clicks are intercepted (detached anchors too)',
  app.includes('installNativeDownloadInterceptor') &&
  app.includes('HTMLAnchorElement.prototype') &&
  app.includes('pwa.saveNativeDownload(this)'));
t('tapped download links are intercepted in the click handler',
  app.includes('pwa.saveNativeDownload(target)'));
t('blob downloads are read and handed to PdTools.saveDownload',
  app.includes('tools.saveDownload({ dataUrl: dataUrl, name: name, mime: mime || \'\' })') ||
  app.includes('tools.saveDownload({ dataUrl:'));
t('remote download links use DownloadManager',
  app.includes('tools.downloadUrl('));
t('file links open in the native viewer instead of a blank WebView',
  app.includes('isNativeFilePath') && app.includes('pwa.openNativeFile('));
t('routes from widget/App Link/notification previews apply on every page',
  app.includes('installNativeRouteBridge') &&
  app.includes("addListener('widgetRoute'") &&
  app.includes('widget.pendingRoute()'));
t('share.open uses the native share sheet before falling back',
  app.includes('tools.shareText'));
t('the native glue never runs on the website',
  app.includes('if (!pwa.isNativeApp() || typeof window === \'undefined\' || !window.open || window.__pdNativeOpenBound) return;') &&
  app.includes('pwa.isNativeApp()'));

/* --------------------------------------------------- Google sign-in flow */
t('account.html keeps the popup flow for the website',
  account.includes('await signInWithPopup(auth, googleProvider)'));
t('account.html redirects instead of popping inside the app',
  account.includes('await signInWithRedirect(auth, googleProvider)') &&
  account.includes('if (isNativeApp())'));
t('account.html completes the redirect result after the reload',
  account.includes('getRedirectResult(auth).then') &&
  account.includes('await ensureUserProfile(res.user)'));
t('account.html cancels quietly when the member abandons Google',
  account.includes('/cancelled|popup-closed|user-cancelled|no-auth-event/i.test(code)'));
t('prayer.html redirects instead of popping inside the app',
  prayer.includes('await signInWithRedirect(auth, new GoogleAuthProvider())'));
t('prayer.html completes the redirect result after the reload',
  prayer.includes('getRedirectResult(auth).then'));

/* ------------------------------------- feature flows that depend on glue */
t('widgets wallpaper can be shared through the native sheet',
  widgets.includes('nativeTools.shareFile'));
t('certificate downloads still flow through a[download] anchors',
  read('assets/pd-certificate.js').includes('a.download = filename'));
t('giving receipt printing still writes a popup document',
  read('assets/pd-giving-admin.js').includes("win.document.write('<!DOCTYPE html>"));
t('Document Studio printing still writes a popup document',
  read('assets/pd-document-studio.js').includes('win.document.close()'));
t('membership card printing still calls window.print()',
  read('membership.html').includes('setTimeout(() => window.print(), 120)'));
t('lesson PDF printing still calls window.print()',
  read('lesson-pdf.html').includes('window.print()'));

console.log('# android-native: ' + passed + ' assertions');
