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
        if (path == null || path.isEmpty()) path = "/";
        if ("/widgets".equalsIgnoreCase(path)) path = "/widgets.html";
        String route = path;
        String query = data.getEncodedQuery();
        if (query != null && !query.isEmpty()) route = route + "?" + query;
        String fragment = data.getEncodedFragment();
        if (fragment != null && !fragment.isEmpty()) route = route + "#" + fragment;
        intent.putExtra("pd_route", route);
    }
}
