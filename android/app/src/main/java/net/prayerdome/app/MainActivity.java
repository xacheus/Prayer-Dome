package net.prayerdome.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.Window;

import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginHandle;

/**
 * The Prayer Dome Android shell.
 *
 * <p>In addition to loading the website, it registers {@link VerseWidgetPlugin}
 * so /widgets.html can style the home-screen and lock-screen verse widget, pin a
 * verse to it, and place a new widget without leaving the page.
 */
public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        normalizeAppLinkIntent(getIntent());
        registerPlugin(VerseWidgetPlugin.class);
        // PdTools: Downloads saves, document viewer, Android print framework,
        // native preview dialog and the device share sheet. Without it the
        // WebView cannot save blob downloads, print, or open PDFs — features
        // that work on the website but silently do nothing in the app.
        registerPlugin(PdToolsPlugin.class);
        super.onCreate(savedInstanceState);
        applyStandaloneSystemBars();
    }

    @Override
    public void onNewIntent(Intent intent) {
        // Tapping the widget or a prayerdome.net App Link while the app is
        // already open must still tell the app where the member came in.
        normalizeAppLinkIntent(intent);
        setIntent(intent);
        super.onNewIntent(intent);
        if (getBridge() != null) {
            PluginHandle handle = getBridge().getPlugin("VerseWidget");
            if (handle != null && handle.getInstance() instanceof VerseWidgetPlugin) {
                ((VerseWidgetPlugin) handle.getInstance()).dispatchRouteFromIntent(intent);
            }
        }
    }

    private void applyStandaloneSystemBars() {
        Window window = getWindow();
        if (window == null) return;
        int primaryDark = ContextCompat.getColor(this, R.color.colorPrimaryDark);
        WindowCompat.setDecorFitsSystemWindows(window, true);
        window.setStatusBarColor(primaryDark);
        window.setNavigationBarColor(primaryDark);
        View decor = window.getDecorView();
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
        if (controller != null) {
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        }
        View content = findViewById(getResources().getIdentifier("content", "id", "android"));
        if (content != null) {
            content.setBackgroundColor(primaryDark);
            ViewCompat.setOnApplyWindowInsetsListener(content, (view, windowInsets) -> {
                Insets bars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
        }
    }

    private void normalizeAppLinkIntent(Intent intent) {
        if (intent == null) return;
        String existing = intent.getStringExtra("pd_route");
        if (existing != null && !existing.isEmpty()) return;
        if (!Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri data = intent.getData();
        if (data == null) return;
        String host = data.getHost();
        if (!"prayerdome.net".equalsIgnoreCase(host) && !"www.prayerdome.net".equalsIgnoreCase(host)) return;
        String path = data.getEncodedPath();
        if (path == null || path.isEmpty() || "/".equals(path) || "/index".equalsIgnoreCase(path)) {
            path = "/index.html";
        } else {
            if (path.length() > 1 && path.endsWith("/")) {
                path = path.substring(0, path.length() - 1);
            }
            String lower = path.toLowerCase();
            if ("/widgets".equals(lower) || "/lock-screen-verse".equals(lower)) path = "/widgets.html";
            else if ("/pastor".equals(lower)) path = "/pastor-portal.html";
            else if ("/pastors".equals(lower)) path = "/team.html";
            else if ("/academy".equals(lower) || "/teaching".equals(lower)) path = "/lessons.html";
            else if ("/prayer-wall".equals(lower)) path = "/prayer.html";
            else if ("/assistant".equals(lower)) path = "/ai-prayer.html";
            else if ("/scripture-studio".equals(lower)) path = "/ai-video.html";
            else if ("/giving".equals(lower)) path = "/give.html";
            else if ("/sermon".equals(lower) || "/sermons-center".equals(lower)) path = "/sermons.html";
            else if ("/bible-translation".equals(lower)) path = "/translate.html";
            else if ("/share".equals(lower)) path = "/share-intake.html";
            else if (lower.startsWith("/team/")) {
                // Individual public team profile. Clean /team/<slug> links used
                // to fall through to the extensionless ".html" branch and
                // dead-end; strip a stray .html and open the profile shell.
                String slug = path.substring("/team/".length()).replaceAll("(?i)\\.html$", "");
                try { slug = Uri.decode(slug); } catch (IllegalArgumentException ignored) { }
                path = "/team-profile.html";
                if (!slug.isEmpty()) {
                    String q = data.getEncodedQuery();
                    path = path + "?slug=" + Uri.encode(slug) + (q != null && !q.isEmpty() ? "&" + q : "");
                }
            } else if (lower.startsWith("/pastors/")) {
                String slug = path.substring("/pastors/".length());
                path = "/team.html";
                if (!slug.isEmpty()) {
                    String q = data.getEncodedQuery();
                    path = path + "?pastor=" + Uri.encode(slug) + (q != null && !q.isEmpty() ? "&" + q : "");
                }
            } else if (lower.startsWith("/lesson/")) {
                String id = path.substring("/lesson/".length());
                path = "/lesson.html";
                if (!id.isEmpty()) {
                    String q = data.getEncodedQuery();
                    path = path + "?id=" + Uri.encode(id) + (q != null && !q.isEmpty() ? "&" + q : "");
                }
            } else if (!lower.startsWith("/api/") && !lower.startsWith("/assets/") && !path.substring(path.lastIndexOf('/') + 1).contains(".")) {
                path = path + ".html";
            }
        }
        String route = path;
        String query = data.getEncodedQuery();
        if (query != null && !query.isEmpty() && !route.contains("?")) route = route + "?" + query;
        String fragment = data.getEncodedFragment();
        if (fragment != null && !fragment.isEmpty()) route = route + "#" + fragment;
        intent.putExtra("pd_route", route);
    }
}
