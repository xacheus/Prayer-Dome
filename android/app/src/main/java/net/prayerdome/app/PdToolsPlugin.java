package net.prayerdome.app;

import android.Manifest;
import android.app.Activity;
import android.app.Dialog;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ImageButton;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Native tools the packaged Android app needs so that features keep the exact
 * behaviour they have on the Prayer Dome website:
 *
 * <ul>
 *   <li>{@code saveDownload} / {@code downloadUrl} — Android WebView has no
 *       download manager for {@code blob:} or {@code data:} links, so every
 *       "Download" button (certificates, CSV/JSON exports, wallpapers,
 *       documents) has to be saved natively into the device Downloads
 *       folder;</li>
 *   <li>{@code openFile} — WebView cannot render PDFs (or zip/Office files),
 *       so a document link opens in the system viewer / browser instead of a
 *       blank page; bundled documents are served from the APK assets through
 *       the existing FileProvider;</li>
 *   <li>{@code printCurrent} / {@code showHtml} / {@code printDialog} /
 *       {@code closeDialog} — WebView has no {@code window.print()} and cannot
 *       open popup windows, so printable receipts, certificates and lesson
 *       pages go through Android's print framework (and the popup content is
 *       rendered in a native preview dialog);</li>
 *   <li>{@code shareText} / {@code shareFile} — Android WebView does not
 *       implement the Web Share API, so the device share sheet is used
 *       directly.</li>
 * </ul>
 *
 * <p>Nothing here touches the database or authentication: file bytes come
 * from the page that was already authorised to produce them, and the plugin
 * only writes to the device (Downloads / cache) or hands content to Android
 * itself (print, share, viewer intents).
 */
@CapacitorPlugin(
    name = "PdTools",
    permissions = @Permission(
        alias = PdToolsPlugin.WRITE_STORAGE,
        strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE }
    )
)
public class PdToolsPlugin extends Plugin {

    static final String WRITE_STORAGE = "writeStorage";

    private static final String TAG = "PdToolsPlugin";
    private static final Pattern DATA_URL = Pattern.compile("^data:([^;,]*)([^,]*),(.*)$", Pattern.DOTALL);
    private static final Pattern HEAD_TAG = Pattern.compile("(?i)<head[^>]*>");
    private static final Pattern WINDOW_PRINT = Pattern.compile("window\\.print\\s*\\(\\s*\\)");

    private Dialog previewDialog;
    private WebView previewWebView;

    /* ------------------------------------------------------------- downloads */

    /**
     * Save a file that the page already holds as a blob/data URL straight into
     * the device Downloads folder. Used by every {@code a[download]} button in
     * the app.
     */
    @PluginMethod
    public void saveDownload(PluginCall call) {
        String dataUrl = call.getString("dataUrl", "");
        String name = call.getString("name", "");
        String mime = call.getString("mime", "");
        if (dataUrl == null || dataUrl.isEmpty()) {
            call.reject("No file data was sent");
            return;
        }

        String[] mimeHolder = { mime == null ? "" : mime };
        byte[] bytes;
        try {
            bytes = decodeDataUrl(dataUrl, mimeHolder);
        } catch (RuntimeException error) {
            Log.w(TAG, "Could not decode download payload", error);
            call.reject("The file could not be decoded");
            return;
        }
        if (bytes == null || bytes.length == 0) {
            call.reject("The file is empty");
            return;
        }

        String fileName = sanitizeFileName(name, mimeHolder[0]);
        String fileMime = (mimeHolder[0] == null || mimeHolder[0].isEmpty()) ? guessMime(fileName) : mimeHolder[0];

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveWithMediaStore(call, fileName, fileMime, bytes);
        } else {
            // Android 7–9 need the legacy storage permission the manifest
            // declares (maxSdkVersion 29). Ask for it once, then retry.
            if (getPermissionState(WRITE_STORAGE) != PermissionState.GRANTED) {
                requestPermissionForAliases(new String[] { WRITE_STORAGE }, call, "afterWriteStoragePermission");
                return;
            }
            saveToPublicDownloads(call, fileName, fileMime, bytes);
        }
    }

    /** Re-enters {@link #saveDownload} after the storage permission answer. */
    @PermissionCallback
    public void afterWriteStoragePermission(PluginCall call) {
        if (getPermissionState(WRITE_STORAGE) != PermissionState.GRANTED) {
            call.reject("storage-permission-denied", "Storage permission is needed to save this file.");
            return;
        }
        saveDownload(call);
    }

    /** Android 10+ (scoped storage): write through MediaStore, no permission. */
    private void saveWithMediaStore(PluginCall call, String name, String mime, byte[] bytes) {
        try {
            ContentResolver resolver = getContext().getContentResolver();
            String displayName = uniqueDisplayName(resolver, name);
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, displayName);
            values.put(MediaStore.Downloads.MIME_TYPE, mime);
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (item == null) {
                call.reject("storage-error", "The device storage did not accept the file.");
                return;
            }
            boolean written = false;
            try (OutputStream out = resolver.openOutputStream(item)) {
                if (out != null) {
                    out.write(bytes);
                    written = true;
                }
            }
            if (!written) {
                resolver.delete(item, null, null);
                call.reject("storage-error", "The file could not be written to Downloads.");
                return;
            }
            values.clear();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(item, values, null, null);
            resolveSaved(call, displayName);
        } catch (RuntimeException | IOException error) {
            Log.w(TAG, "MediaStore save failed", error);
            call.reject("storage-error", "The file could not be saved: " + error.getMessage());
        }
    }

    /** Android 7–9: direct write into the public Downloads folder. */
    private void saveToPublicDownloads(PluginCall call, String name, String mime, byte[] bytes) {
        try {
            File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            if (!dir.exists() && !dir.mkdirs()) {
                call.reject("storage-error", "The Downloads folder is not available on this device.");
                return;
            }
            File outFile = uniqueFile(dir, name);
            try (FileOutputStream out = new FileOutputStream(outFile)) {
                out.write(bytes);
            }
            try {
                MediaScannerConnection.scanFile(
                    getContext(),
                    new String[] { outFile.getAbsolutePath() },
                    new String[] { mime },
                    null
                );
            } catch (RuntimeException ignored) {
                // The file is already saved; the gallery indexer is a bonus.
            }
            resolveSaved(call, outFile.getName());
        } catch (RuntimeException | IOException error) {
            Log.w(TAG, "Legacy save failed", error);
            call.reject("storage-error", "The file could not be saved: " + error.getMessage());
        }
    }

    /**
     * Ask DownloadManager to fetch a remote file into Downloads. DownloadManager
     * needs no storage permission on any Android version, so absolute http(s)
     * links take this path.
     */
    @PluginMethod
    public void downloadUrl(PluginCall call) {
        String url = call.getString("url", "");
        String name = call.getString("name", "");
        if (url == null || !url.matches("(?i)^https?://.*")) {
            call.reject("Only http(s) download links can be handed to the system downloader.");
            return;
        }
        Uri parsed = Uri.parse(url);
        String host = parsed.getHost() == null ? "" : parsed.getHost().toLowerCase(Locale.US);
        if (host.equals("localhost") || host.equals("127.0.0.1")) {
            call.reject("Local files must be saved with saveDownload.");
            return;
        }
        try {
            DownloadManagerHolder holder = enqueueDownload(url, sanitizeFileName(name, null));
            JSObject result = new JSObject();
            result.put("started", true);
            result.put("id", holder.id);
            result.put("name", holder.name);
            call.resolve(result);
        } catch (RuntimeException error) {
            Log.w(TAG, "DownloadManager enqueue failed", error);
            call.reject("download-failed", "The download could not be started: " + error.getMessage());
        }
    }

    private static final class DownloadManagerHolder {
        final long id;
        final String name;

        DownloadManagerHolder(long id, String name) {
            this.id = id;
            this.name = name;
        }
    }

    private DownloadManagerHolder enqueueDownload(String url, String name) {
        android.app.DownloadManager manager =
            (android.app.DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
        if (manager == null) {
            throw new IllegalStateException("DownloadManager is unavailable");
        }
        File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        File target = uniqueFile(dir, name);
        android.app.DownloadManager.Request request = new android.app.DownloadManager.Request(Uri.parse(url));
        request.setTitle(target.getName());
        request.setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, target.getName());
        String mime = guessMime(target.getName());
        if (!"application/octet-stream".equals(mime)) {
            request.setMimeType(mime);
        }
        long id = manager.enqueue(request);
        return new DownloadManagerHolder(id, target.getName());
    }

    private void resolveSaved(PluginCall call, String name) {
        JSObject result = new JSObject();
        result.put("saved", true);
        result.put("destination", "Downloads");
        result.put("name", name);
        call.resolve(result);
    }

    /* ---------------------------------------------------------- file viewer */

    /**
     * Open a document the WebView cannot render itself (PDF, zip, Office).
     * Local paths are served from the bundled APK assets through the app's
     * FileProvider; anything else opens in the system viewer/browser — the
     * same end result as a new browser tab on the website.
     */
    @PluginMethod
    public void openFile(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.isEmpty()) {
            call.reject("No file link was sent");
            return;
        }
        Uri parsed;
        try {
            parsed = Uri.parse(url);
        } catch (RuntimeException error) {
            call.reject("The file link is not valid");
            return;
        }
        String host = parsed.getHost();
        String path = parsed.getPath();
        boolean local = host == null || host.isEmpty()
            || "localhost".equalsIgnoreCase(host)
            || "127.0.0.1".equalsIgnoreCase(host);
        if (local && path != null && !path.isEmpty()) {
            openBundledAsset(call, path);
        } else {
            openExternalUrl(call, url);
        }
    }

    private void openBundledAsset(PluginCall call, String path) {
        if (!path.startsWith("/") || path.contains("..")) {
            call.reject("The file path is not valid");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("no-activity");
            return;
        }
        final Uri[] target = { null };
        try {
            File cacheDir = new File(getContext().getCacheDir(), "pd_files");
            if (!cacheDir.exists() && !cacheDir.mkdirs()) {
                throw new IOException("cache unavailable");
            }
            File outFile = uniqueFile(cacheDir, new File(path).getName());
            boolean copied = false;
            try (InputStream in = getContext().getAssets().open("public" + path)) {
                try (OutputStream out = new FileOutputStream(outFile)) {
                    byte[] buffer = new byte[8192];
                    int read;
                    while ((read = in.read(buffer)) > 0) {
                        out.write(buffer, 0, read);
                    }
                }
                copied = true;
            } catch (IOException missing) {
                // Not bundled (added to the website after this build): fall
                // back to the live site, which serves the same document.
                openExternalUrl(call, "https://www.prayerdome.net" + path);
                return;
            }
            if (!copied) {
                openExternalUrl(call, "https://www.prayerdome.net" + path);
                return;
            }
            target[0] = FileProvider.getUriForFile(
                getContext(),
                getContext().getPackageName() + ".fileprovider",
                outFile
            );
        } catch (RuntimeException | IOException error) {
            Log.w(TAG, "Bundled file open failed", error);
            openExternalUrl(call, "https://www.prayerdome.net" + path);
            return;
        }

        final Uri contentUri = target[0];
        activity.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(contentUri, guessMime(new File(path).getName()));
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                activity.startActivity(intent);
                call.resolve();
            } catch (RuntimeException error) {
                call.reject("no-viewer", "No app on this device can open this document.");
            }
        });
    }

    private void openExternalUrl(PluginCall call, String url) {
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("no-activity");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                call.resolve();
            } catch (RuntimeException error) {
                call.reject("no-viewer", "No app on this device can open this link.");
            }
        });
    }

    /* --------------------------------------------------------------- print */

    /**
     * Print the page the member is looking at (window.print() on the website).
     * Uses Android's print framework against the live WebView so the page's
     * print stylesheet applies exactly as it does in a desktop browser.
     */
    @PluginMethod
    public void printCurrent(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("no-activity");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                WebView webView = getBridge() == null ? null : getBridge().getWebView();
                if (webView == null) {
                    call.reject("no-webview");
                    return;
                }
                PrintManager manager = (PrintManager) activity.getSystemService(Context.PRINT_SERVICE);
                if (manager == null) {
                    call.reject("print-unavailable", "Printing is not available on this device.");
                    return;
                }
                PrintDocumentAdapter adapter = webView.createPrintDocumentAdapter("Prayer Dome");
                manager.print("Prayer Dome", adapter, null);
                call.resolve();
            } catch (RuntimeException error) {
                Log.w(TAG, "Print failed", error);
                call.reject("print-failed", "Printing is not available: " + error.getMessage());
            }
        });
    }

    /**
     * Show the HTML a popup window would have shown (certificate previews,
     * printable receipts) inside a native full-screen preview dialog. The
     * content's own {@code window.print()} calls are rewritten to a shim that
     * prints this dialog through Android's print framework, so embedded
     * auto-print scripts keep working without a real popup window.
     */
    @PluginMethod
    public void showHtml(PluginCall call) {
        String html = call.getString("html", "");
        if (html == null || html.isEmpty()) {
            call.reject("No preview content was sent");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("no-activity");
            return;
        }
        final String prepared = preparePrintableHtml(html);
        activity.runOnUiThread(() -> {
            try {
                if (previewDialog != null && previewDialog.isShowing() && previewWebView != null) {
                    previewWebView.loadDataWithBaseURL(null, prepared, "text/html", "utf-8", null);
                    call.resolve();
                    return;
                }
                createPreviewDialog(activity, prepared);
                call.resolve();
            } catch (RuntimeException error) {
                Log.w(TAG, "Preview failed", error);
                call.reject("preview-failed", "The preview could not be opened: " + error.getMessage());
            }
        });
    }

    /** Print the preview dialog's document (win.print() inside the popup HTML). */
    @PluginMethod
    public void printDialog(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("no-activity");
            return;
        }
        activity.runOnUiThread(() -> {
            if (previewWebView == null) {
                call.reject("no-preview", "There is no preview open to print.");
                return;
            }
            try {
                printWebView(activity, previewWebView);
                call.resolve();
            } catch (RuntimeException error) {
                Log.w(TAG, "Preview print failed", error);
                call.reject("print-failed", "Printing is not available: " + error.getMessage());
            }
        });
    }

    @PluginMethod
    public void closeDialog(PluginCall call) {
        dismissPreview();
        call.resolve();
    }

    private void createPreviewDialog(Activity activity, String html) {
        Dialog dialog = new Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar);
        FrameLayout root = new FrameLayout(activity);

        WebView webView = new WebView(activity);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri == null || uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);
                // The preview is a self-contained document; keep the member
                // inside it instead of navigating the dialog away.
                return !("about".equals(scheme) || "data".equals(scheme) || "blob".equals(scheme));
            }
        });
        webView.addJavascriptInterface(new PrintBridge(this), "PdNativePrint");

        root.addView(webView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        ImageButton close = new ImageButton(activity);
        close.setImageResource(R.drawable.pd_preview_close);
        close.setPadding(dp(activity, 14), dp(activity, 14), dp(activity, 14), dp(activity, 14));
        close.setContentDescription("Close preview");
        FrameLayout.LayoutParams closeParams = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.TOP | Gravity.END
        );
        closeParams.setMargins(dp(activity, 10), dp(activity, 10), dp(activity, 10), dp(activity, 10));
        close.setOnClickListener(v -> dismissPreview());
        root.addView(close, closeParams);

        dialog.setContentView(root);
        dialog.setCancelable(true);
        dialog.setOnDismissListener(d -> {
            if (previewWebView != null) {
                try {
                    previewWebView.destroy();
                } catch (RuntimeException ignored) { /* already gone */ }
            }
            previewWebView = null;
            previewDialog = null;
        });
        dialog.show();
        previewDialog = dialog;
        previewWebView = webView;
        webView.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    /** Rewrites popup-side window.print() calls and installs the shim. */
    private static String preparePrintableHtml(String html) {
        String rewritten = WINDOW_PRINT.matcher(html).replaceAll(
            "window.__pdNativePrint && window.__pdNativePrint()"
        );
        String shim = "<script>window.__pdNativePrint=function(){try{PdNativePrint.print();}catch(e){}}</script>";
        Matcher head = HEAD_TAG.matcher(rewritten);
        if (head.find()) {
            return rewritten.substring(0, head.end()) + shim + rewritten.substring(head.end());
        }
        return shim + rewritten;
    }

    private void printWebView(Activity activity, WebView webView) {
        PrintManager manager = (PrintManager) activity.getSystemService(Context.PRINT_SERVICE);
        if (manager == null) {
            throw new IllegalStateException("PrintManager unavailable");
        }
        manager.print("Prayer Dome", webView.createPrintDocumentAdapter("Prayer Dome"), null);
    }

    /** Called by the preview dialog's page through the JavascriptInterface. */
    void printFromPreview() {
        Activity activity = getActivity();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            if (previewWebView == null) return;
            try {
                printWebView(activity, previewWebView);
            } catch (RuntimeException error) {
                Log.w(TAG, "Preview auto-print failed", error);
            }
        });
    }

    private void dismissPreview() {
        Activity activity = getActivity();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            if (previewDialog != null) {
                try {
                    previewDialog.dismiss();
                } catch (RuntimeException ignored) { /* already gone */ }
                previewDialog = null;
                previewWebView = null;
            }
        });
    }

    /** Bridge the preview page can call: {@code PdNativePrint.print()}. */
    public static class PrintBridge {
        private final PdToolsPlugin plugin;

        PrintBridge(PdToolsPlugin plugin) {
            this.plugin = plugin;
        }

        @JavascriptInterface
        public void print() {
            plugin.printFromPreview();
        }
    }

    /* --------------------------------------------------------------- share */

    /**
     * Open the device share sheet for text + link (Web Share API parity —
     * Android WebView never exposes navigator.share).
     */
    @PluginMethod
    public void shareText(PluginCall call) {
        String title = call.getString("title", "Prayer Dome");
        String text = call.getString("text", "");
        String url = call.getString("url", "");
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("no-activity");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                StringBuilder body = new StringBuilder(text == null ? "" : text);
                if (url != null && !url.isEmpty()) {
                    if (body.length() > 0) body.append('\n');
                    body.append(url);
                }
                Intent intent = new Intent(Intent.ACTION_SEND);
                intent.setType("text/plain");
                if (title != null && !title.isEmpty()) {
                    intent.putExtra(Intent.EXTRA_TITLE, title);
                }
                intent.putExtra(Intent.EXTRA_TEXT, body.toString());
                activity.startActivity(Intent.createChooser(intent, title == null ? "Prayer Dome" : title));
                call.resolve();
            } catch (RuntimeException error) {
                call.reject("share-failed", "Sharing is not available: " + error.getMessage());
            }
        });
    }

    /**
     * Share a file (for example today's verse wallpaper) through the device
     * share sheet. The bytes arrive as a data URL, are staged in the app cache
     * and handed out through the existing FileProvider.
     */
    @PluginMethod
    public void shareFile(PluginCall call) {
        String dataUrl = call.getString("dataUrl", "");
        String name = call.getString("name", "");
        String mime = call.getString("mime", "");
        if (dataUrl == null || dataUrl.isEmpty()) {
            call.reject("No file data was sent");
            return;
        }
        String[] mimeHolder = { mime == null ? "" : mime };
        byte[] bytes;
        try {
            bytes = decodeDataUrl(dataUrl, mimeHolder);
        } catch (RuntimeException error) {
            call.reject("The file could not be decoded");
            return;
        }
        if (bytes == null || bytes.length == 0) {
            call.reject("The file is empty");
            return;
        }
        final String fileName = sanitizeFileName(name, mimeHolder[0]);
        final String fileMime = (mimeHolder[0] == null || mimeHolder[0].isEmpty())
            ? guessMime(fileName) : mimeHolder[0];
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("no-activity");
            return;
        }
        final Uri contentUri;
        try {
            File cacheDir = new File(getContext().getCacheDir(), "pd_share");
            if (!cacheDir.exists() && !cacheDir.mkdirs()) {
                throw new IOException("cache unavailable");
            }
            File outFile = uniqueFile(cacheDir, fileName);
            try (FileOutputStream out = new FileOutputStream(outFile)) {
                out.write(bytes);
            }
            contentUri = FileProvider.getUriForFile(
                getContext(),
                getContext().getPackageName() + ".fileprovider",
                outFile
            );
        } catch (RuntimeException | IOException error) {
            Log.w(TAG, "Share staging failed", error);
            call.reject("share-failed", "The file could not be prepared for sharing.");
            return;
        }

        activity.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_SEND);
                intent.setType(fileMime);
                intent.putExtra(Intent.EXTRA_STREAM, contentUri);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                activity.startActivity(Intent.createChooser(intent, fileName));
                call.resolve();
            } catch (RuntimeException error) {
                call.reject("share-failed", "Sharing is not available: " + error.getMessage());
            }
        });
    }

    /* -------------------------------------------------------------- helpers */

    private static byte[] decodeDataUrl(String dataUrl, String[] mimeOut) {
        if (dataUrl == null || dataUrl.isEmpty()) {
            throw new IllegalArgumentException("empty payload");
        }
        if (!dataUrl.startsWith("data:")) {
            // Plain base64 without the data: prefix.
            return Base64.decode(dataUrl, Base64.DEFAULT);
        }
        Matcher matcher = DATA_URL.matcher(dataUrl);
        if (!matcher.matches()) {
            throw new IllegalArgumentException("unsupported data url");
        }
        String mime = matcher.group(1);
        String params = matcher.group(2) == null ? "" : matcher.group(2);
        String payload = matcher.group(3) == null ? "" : matcher.group(3);
        if (mimeOut != null && (mimeOut[0] == null || mimeOut[0].isEmpty())
            && mime != null && !mime.isEmpty()) {
            mimeOut[0] = mime;
        }
        if (params.toLowerCase(Locale.US).contains(";base64")) {
            return Base64.decode(payload, Base64.DEFAULT);
        }
        return Uri.decode(payload).getBytes(StandardCharsets.UTF_8);
    }

    private static String sanitizeFileName(String name, String mime) {
        String cleaned = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        while (cleaned.startsWith(".")) {
            cleaned = cleaned.substring(1);
        }
        if (cleaned.length() > 120) {
            int dot = cleaned.lastIndexOf('.');
            String ext = dot > 0 ? cleaned.substring(dot) : "";
            String base = dot > 0 ? cleaned.substring(0, dot) : cleaned;
            int keep = Math.max(0, 120 - ext.length());
            cleaned = base.substring(0, Math.min(base.length(), keep)) + ext;
        }
        if (cleaned.isEmpty()) {
            cleaned = mime != null && mime.toLowerCase(Locale.US).contains("pdf")
                ? "prayer-dome-download.pdf" : "prayer-dome-download";
        }
        return cleaned;
    }

    private static String guessMime(String name) {
        String lower = name == null ? "" : name.toLowerCase(Locale.US);
        if (lower.endsWith(".pdf")) return "application/pdf";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".gif")) return "image/gif";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".csv")) return "text/csv";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain";
        if (lower.endsWith(".zip")) return "application/zip";
        if (lower.endsWith(".doc")) return "application/msword";
        if (lower.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        if (lower.endsWith(".xls")) return "application/vnd.ms-excel";
        if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        if (lower.endsWith(".ppt")) return "application/vnd.ms-powerpoint";
        if (lower.endsWith(".pptx")) return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
        if (lower.endsWith(".epub")) return "application/epub+zip";
        if (lower.endsWith(".wav")) return "audio/wav";
        if (lower.endsWith(".mp3")) return "audio/mpeg";
        if (lower.endsWith(".mp4")) return "video/mp4";
        if (lower.endsWith(".webm")) return "video/webm";
        return "application/octet-stream";
    }

    private static File uniqueFile(File dir, String name) {
        File candidate = new File(dir, name);
        if (!candidate.exists()) return candidate;
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        int counter = 1;
        while (true) {
            candidate = new File(dir, base + " (" + (counter++) + ")" + ext);
            if (!candidate.exists()) return candidate;
        }
    }

    private static String uniqueDisplayName(ContentResolver resolver, String name) {
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        String candidate = name;
        int counter = 1;
        while (displayNameExists(resolver, candidate)) {
            candidate = base + " (" + (counter++) + ")" + ext;
        }
        return candidate;
    }

    private static boolean displayNameExists(ContentResolver resolver, String name) {
        try (Cursor cursor = resolver.query(
            MediaStore.Downloads.EXTERNAL_CONTENT_URI,
            new String[] { MediaStore.Downloads.DISPLAY_NAME },
            MediaStore.Downloads.DISPLAY_NAME + "=?",
            new String[] { name },
            null
        )) {
            return cursor != null && cursor.getCount() > 0;
        } catch (RuntimeException error) {
            return false;
        }
    }

    private static int dp(Context context, int value) {
        return (int) (value * context.getResources().getDisplayMetrics().density + 0.5f);
    }
}
