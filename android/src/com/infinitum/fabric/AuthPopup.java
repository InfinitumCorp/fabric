package com.infinitum.fabric;

import android.graphics.Color;
import android.net.Uri;
import android.os.Message;
import android.view.View;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.util.Locale;

/**
 * The page's pop-up windows. FabriC++ signs in with Cumulus://ID in a window of its own
 * (window.open), and the IdP sends that window back to the relay's /cid-callback.html, which hands
 * the code to the app over a BroadcastChannel and closes itself. A WebView has no windows, so this
 * shows the pop-up over the app until the callback page closes it (or Back does).
 *
 * Only the sign-in itself stays in the app: a pop-up whose first page is not the relay or a
 * Cumulus://ID host opens in the browser instead, as every other outside link does.
 */
final class AuthPopup {
    interface Host {
        boolean sameOrigin(Uri u);
        boolean release();
        void openOutside(Uri u);
    }

    private final MainActivity activity;
    private final FrameLayout parent;
    private final Host host;
    private WebView popup;
    private boolean shown;

    AuthPopup(MainActivity activity, FrameLayout parent, Host host) {
        this.activity = activity;
        this.parent = parent;
        this.host = host;
    }

    /** May this host be shown inside the app as a pop-up? The relay itself and Cumulus://ID only. */
    static boolean signInHost(Uri u, boolean release) {
        return u != null && signInHost(u.getScheme(), u.getHost(), release);
    }

    static boolean signInHost(String scheme, String host, boolean release) {
        if (scheme == null || host == null) return false;
        String h = host.toLowerCase(Locale.ROOT);
        String s = scheme.toLowerCase(Locale.ROOT);
        if ("https".equals(s)) return h.equals("cumuluscloud.app") || h.endsWith(".cumuluscloud.app");
        // a development Cumulus://ID stand-in on this device
        return !release && "http".equals(s) && (h.equals("localhost") || h.equals("127.0.0.1"));
    }

    boolean isOpen() {
        return popup != null;
    }

    /** WebChromeClient.onCreateWindow: a new pop-up, kept hidden until its first page is known. */
    boolean create(WebView opener, Message resultMsg) {
        close();
        WebView w = new WebView(activity);
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(opener.getSettings().getUserAgentString());
        w.setBackgroundColor(Color.WHITE);
        w.setVisibility(View.INVISIBLE);
        w.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return !allow(req.getUrl());
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (view == popup && !shown && !"about:blank".equals(url)) {
                    if (allow(Uri.parse(url))) return;
                    view.stopLoading();
                }
            }
        });
        w.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onCloseWindow(WebView window) {
                if (window == popup) close();
            }
        });
        popup = w;
        shown = false;
        parent.addView(w, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
        transport.setWebView(w);
        resultMsg.sendToTarget();
        return true;
    }

    /**
     * The first real page decides: sign-in hosts show the pop-up, anything else goes to the
     * browser and the pop-up is dropped. Once shown, the pop-up stays on https (or the relay).
     */
    private boolean allow(Uri u) {
        if (popup == null) return false;
        boolean inApp = host.sameOrigin(u) || signInHost(u, host.release());
        if (!shown) {
            if (inApp) {
                shown = true;
                popup.setVisibility(View.VISIBLE);
                popup.requestFocus();
                return true;
            }
            if ("http".equals(u.getScheme()) || "https".equals(u.getScheme())) host.openOutside(u);
            activity.runOnUiThread(this::close);
            return false;
        }
        // an IdP may pass through its own pages (for example a linked provider); never plain http
        // or app schemes
        return inApp || "https".equals(u.getScheme());
    }

    /** Back inside the pop-up: its own history first, then close it. */
    boolean back() {
        if (popup == null) return false;
        if (popup.canGoBack()) popup.goBack(); else close();
        return true;
    }

    void close() {
        WebView w = popup;
        popup = null;
        shown = false;
        if (w == null) return;
        parent.removeView(w);
        w.stopLoading();
        w.loadUrl("about:blank");
        w.destroy();
    }
}
