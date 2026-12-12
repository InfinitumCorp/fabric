package com.infinitum.fabric;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.view.Gravity;
import android.graphics.Typeface;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.ArrayList;
import java.util.List;

/**
 * FabriC++ for Android: the web client in a WebView, pointed at one relay. All crypto, the vault
 * and the on-device AI run in the page exactly as in a browser; this shell only adds the camera and
 * microphone permissions calls need, and keeps navigation on the relay's own origin.
 *
 * Relay: http://localhost:8788/ by default (a development relay reached over `adb reverse`).
 * Set another with: adb shell am start -n com.infinitum.fabric/.MainActivity -e relay https://relay.example
 * Only https relays are accepted, apart from localhost.
 */
public class MainActivity extends Activity {
    /** Set by Gradle. Release builds are locked to DEFAULT_RELAY: the relay serves the app's own code. */
    private static final String DEFAULT_RELAY = BuildConfig.DEFAULT_RELAY;
    private static final boolean RELEASE = BuildConfig.RELEASE;
    private static final int PERMS = 1;
    private static final int PICK_FILE = 2;
    private static final int GEO = 3;
    private static final int SAVE_FILE = 4;
    /** Largest file the page can hand over for saving (a backup with photos, an exported chat). */
    private static final int MAX_SAVE_BYTES = 64 * 1024 * 1024;
    private GeolocationPermissions.Callback geoPending;
    private String geoOrigin;

    private WebView web;
    private Uri relay;
    private Ads ads;
    private PermissionRequest pending;
    private ValueCallback<Uri[]> filePicked;
    private byte[] saveBytes; // waiting for the person to pick where it goes
    private FrameLayout root;
    private View boot;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        SharedPreferences prefs = getSharedPreferences("fabric", MODE_PRIVATE);
        if (RELEASE) {
            relay = Uri.parse(DEFAULT_RELAY);
        } else {
            String chosen = getIntent().getStringExtra("relay");
            if (chosen != null && allowedRelay(Uri.parse(chosen))) prefs.edit().putString("relay", chosen).apply();
            relay = Uri.parse(prefs.getString("relay", DEFAULT_RELAY));
            if (!allowedRelay(relay)) relay = Uri.parse(DEFAULT_RELAY);
        }

        // debuggable builds only (FABRIC_DEBUG=1 bash android/build.sh); release builds never expose the page
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true);
        web = new WebView(this);
        web.setBackgroundColor(Color.WHITE);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.WHITE);
        root.addView(web, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        boot = bootScreen();
        root.addView(boot, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setBackgroundColor(Color.WHITE);
        column.addView(root, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
        FrameLayout adSlot = new FrameLayout(this);
        LinearLayout adStrip = new LinearLayout(this);
        adStrip.setOrientation(LinearLayout.VERTICAL);
        adStrip.setBackgroundColor(Color.WHITE);
        adStrip.addView(adSlot, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        adStrip.setVisibility(View.GONE);
        column.addView(adStrip, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        ads = new Ads(this, adStrip, adSlot);
        setContentView(column);
        fitSystemBars(column);
        // the page tells the shell when it switches to dark, so the status and navigation bars match
        web.addJavascriptInterface(new Shell(), "FabricShell");
        WebSettings s = web.getSettings();
        s.setGeolocationEnabled(true); // the page asks only when you send your location
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " FabricAndroid/0.20.0");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                // the page shows the same centered mark until it's ready, so the hand-off is seamless
                if (boot != null) {
                    View b = boot;
                    boot = null;
                    b.animate().alpha(0f).setDuration(180).withEndAction(() -> root.removeView(b)).start();
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (sameOrigin(u)) return false;
                if ("fabric".equals(u.getScheme())) { openBotLink(u); return true; }
                // anything else (docs, checkout pages) opens in the browser, never inside the app;
                // only web, mail and phone links: a chat link can't reach content:, market: or other apps' schemes
                String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(java.util.Locale.ROOT);
                if (!(scheme.equals("https") || scheme.equals("http") || scheme.equals("mailto") || scheme.equals("tel"))) return true;
                try {
                    Intent open = new Intent(Intent.ACTION_VIEW, u);
                    open.addCategory(Intent.CATEGORY_BROWSABLE);
                    startActivity(open);
                } catch (Exception ignored) { }
                return true;
            }

            /** The page's renderer died (out of memory, crash): start over instead of taking the app down. */
            @Override
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                if (view != web) return false;
                root.removeView(web);
                web.destroy();
                web = null;
                Intent again = getIntent();
                finish();
                startActivity(again);
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> askFor(request));
            }

            /** Location, for Send > Location only: the relay's own page, never remembered by the WebView. */
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                if (!sameOrigin(Uri.parse(origin))) { callback.invoke(origin, false, false); return; }
                if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                    || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                    callback.invoke(origin, true, false);
                    return;
                }
                geoPending = callback;
                geoOrigin = origin;
                requestPermissions(new String[] { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }, GEO);
            }

            /** Photos and files to send: Android's own picker, nothing read without the user choosing. */
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePicked != null) filePicked.onReceiveValue(null);
                filePicked = callback;
                try {
                    startActivityForResult(params.createIntent(), PICK_FILE);
                } catch (Exception e) {
                    filePicked = null;
                    callback.onReceiveValue(null);
                    return false;
                }
                return true;
            }
        });

        // a saved state that can't be restored would leave a blank page: load the relay instead
        if (state == null || web.restoreState(state) == null) web.loadUrl(withBotLink(relay, getIntent().getData()));
    }

    /**
     * Bot deep links: fabric://bot/<name>?start=<param>. Only a checked bot name and start parameter
     * are passed on, as query parameters of the relay's own page, so a link can't repoint the app.
     */
    private static String[] botLink(Uri u) {
        if (u == null || !"fabric".equals(u.getScheme()) || !"bot".equals(u.getHost())) return null;
        java.util.List<String> seg = u.getPathSegments();
        String name = seg.isEmpty() ? null : seg.get(0).toLowerCase(java.util.Locale.ROOT);
        if (name == null || !name.matches("[a-z0-9_]{1,21}bot")) return null;
        String start = u.getQueryParameter("start");
        if (start != null && !start.matches("[A-Za-z0-9_-]{1,64}")) start = null;
        return new String[] { name, start };
    }

    private static String withBotLink(Uri relay, Uri link) {
        String[] b = botLink(link);
        if (b == null) return relay.toString();
        Uri.Builder u = relay.buildUpon().appendQueryParameter("bot", b[0]);
        if (b[1] != null) u.appendQueryParameter("start", b[1]);
        return u.build().toString();
    }

    /** The app is already open (singleTask): hand the link to the page. */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!finishCidSignIn(intent.getData())) openBotLink(intent.getData());
    }

    /**
     * Cumulus://ID sign-in runs in the phone's browser, whose callback page can't reach this
     * WebView; the relay sends the browser on to fabric://cid?state=...&code=... instead. Code and
     * state go to the page exactly as the callback page would pass them (the "fabric-cid"
     * BroadcastChannel). The page takes only the state of a sign-in it started, and the relay
     * finishes it only on the socket that started it, so a link made up by anyone else does nothing.
     */
    private boolean finishCidSignIn(Uri u) {
        if (u == null || !"fabric".equals(u.getScheme()) || !"cid".equals(u.getHost())) return false;
        String state = u.getQueryParameter("state");
        if (web == null || state == null || !state.matches("[A-Za-z0-9_-]{8,128}")) return true;
        String code = u.getQueryParameter("code");
        String error = u.getQueryParameter("error");
        String about = u.getQueryParameter("error_description");
        try {
            org.json.JSONObject msg = new org.json.JSONObject()
                .put("type", "code")
                .put("state", state)
                .put("code", code != null && code.length() <= 2048 ? code : org.json.JSONObject.NULL)
                .put("error", error != null && error.length() <= 64 ? error : org.json.JSONObject.NULL)
                .put("errorDescription", about != null && about.length() <= 512 ? about : org.json.JSONObject.NULL);
            web.evaluateJavascript("(() => { const c = new BroadcastChannel('fabric-cid'); c.postMessage(" + msg + "); c.close(); })()", null);
        } catch (org.json.JSONException ignored) { }
        return true;
    }

    private void openBotLink(Uri link) {
        String[] b = botLink(link);
        if (b == null || web == null) return;
        String href = "fabric://bot/" + b[0] + (b[1] != null ? "?start=" + b[1] : "");
        web.evaluateJavascript("window.fabricOpenLink && window.fabricOpenLink(" + org.json.JSONObject.quote(href) + ")", null);
    }

    /**
     * Android 15 draws apps edge to edge (behind the status bar, navigation bar and keyboard) and
     * ignores adjustResize, so pad the page by those insets ourselves, and use dark system icons
     * on the white background so the clock and battery stay readable instead of covering the page.
     */
    private void fitSystemBars(View root) {
        applyBars(false);
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            });
        }
    }

    /** Light bars with dark icons, or dark bars with light icons, to match the page's theme. */
    @SuppressWarnings("deprecation")
    private void applyBars(boolean dark) {
        Window w = getWindow();
        int bg = dark ? Color.rgb(0x15, 0x18, 0x1b) : Color.WHITE;
        w.setStatusBarColor(bg);
        w.setNavigationBarColor(bg);
        if (root != null) root.setBackgroundColor(bg);
        if (web != null) web.setBackgroundColor(bg);
        if (Build.VERSION.SDK_INT >= 30) {
            int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            WindowInsetsController c = w.getInsetsController();
            if (c != null) c.setSystemBarsAppearance(dark ? 0 : light, light);
        } else {
            w.getDecorView().setSystemUiVisibility(dark ? 0 : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }
    }

    /** What the page may ask of the shell. Only the relay's own pages ever load in this WebView. */
    private class Shell {
        @JavascriptInterface
        public void setDarkBars(boolean dark) {
            runOnUiThread(() -> applyBars(dark));
        }

        /** This app takes Cumulus://ID sign-ins back from the browser (fabric://cid, see finishCidSignIn). */
        @JavascriptInterface
        public boolean takesCidReturn() {
            return true;
        }

        /** Whether this device can place calls over its own SIM (phones yes, most tablets no). */
        @JavascriptInterface
        public boolean canCarrierCall() {
            PackageManager pm = getPackageManager();
            // FEATURE_TELEPHONY_CALLING exists from Android 13; older devices only report FEATURE_TELEPHONY
            return android.os.Build.VERSION.SDK_INT >= 33
                ? pm.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_CALLING)
                : pm.hasSystemFeature(PackageManager.FEATURE_TELEPHONY);
        }

        /** Status or a public channel may show an ad. Chats, private groups and calls pass "". */
        @JavascriptInterface
        public void setAdPlace(String place) {
            boolean show = "status".equals(place) || "channel".equals(place);
            runOnUiThread(() -> { if (ads != null) ads.onPlace(show); });
        }

        /**
         * Save a file the page made (a backup, an exported chat, a received file). A WebView does not
         * download blob: links, so the page hands the bytes over here. Android's own "Save to" picker
         * asks where it goes: the page cannot write anywhere by itself.
         */
        @JavascriptInterface
        public boolean saveFile(String name, String mime, String base64) {
            if (base64 == null || base64.length() > MAX_SAVE_BYTES / 3 * 4 + 4) return false;
            byte[] bytes;
            try {
                bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
            } catch (IllegalArgumentException e) {
                return false;
            }
            String title = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
            if (title.isEmpty() || title.length() > 120) title = "download";
            String type = mime != null && mime.matches("[a-z0-9.+-]+/[a-z0-9.+-]+") ? mime : "application/octet-stream";
            String chosenTitle = title;
            runOnUiThread(() -> {
                saveBytes = bytes;
                Intent pick = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(type)
                    .putExtra(Intent.EXTRA_TITLE, chosenTitle);
                try { startActivityForResult(pick, SAVE_FILE); } catch (Exception e) { saveBytes = null; }
            });
            return true;
        }

        /**
         * Hand a number to the phone's own dialer, over the carrier. ACTION_DIAL only fills the number
         * in: the person presses Call in Android's dialer, so the app holds no call permission and a
         * page can never place a call by itself.
         */
        @JavascriptInterface
        public boolean carrierCall(String number) {
            if (number == null || !number.matches("\\+?[0-9*#]{3,20}")) return false;
            runOnUiThread(() -> {
                try { startActivity(new Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", number, null))); } catch (Exception ignored) { }
            });
            return true;
        }
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        if (code == SAVE_FILE) {
            byte[] bytes = saveBytes;
            saveBytes = null;
            Uri target = result == RESULT_OK && data != null ? data.getData() : null;
            if (bytes == null || target == null) return; // cancelled
            new Thread(() -> {
                try (java.io.OutputStream out = getContentResolver().openOutputStream(target)) {
                    if (out != null) out.write(bytes);
                } catch (Exception ignored) { }
            }).start();
            return;
        }
        if (code == PICK_FILE) {
            if (filePicked != null) filePicked.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            filePicked = null;
            return;
        }
        super.onActivityResult(code, result, data);
    }

    /** Boot screen: the FabriC++ F and wordmark, centered on white, while the page loads. */
    private View bootScreen() {
        float dp = getResources().getDisplayMetrics().density;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.WHITE);
        box.setClickable(true);
        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.icon);
        box.addView(mark, new LinearLayout.LayoutParams((int) (144 * dp), (int) (144 * dp)));
        TextView word = new TextView(this);
        word.setText("FabriC++™");
        word.setTextColor(Color.rgb(0x11, 0x18, 0x20));
        word.setTextSize(30);
        word.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
        word.setLetterSpacing(-0.04f);
        word.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = (int) (-20 * dp);
        box.addView(word, lp);
        return box;
    }

    private static boolean allowedRelay(Uri u) {
        if (u == null || u.getHost() == null) return false;
        if ("https".equals(u.getScheme())) return true;
        return !RELEASE && "http".equals(u.getScheme()) && ("localhost".equals(u.getHost()) || "127.0.0.1".equals(u.getHost()));
    }

    private boolean sameOrigin(Uri u) {
        return u != null && relay.getScheme().equals(u.getScheme()) && relay.getHost().equals(u.getHost()) && relay.getPort() == u.getPort();
    }

    /** Camera/microphone for the relay's own page only, after Android's own permission prompt. */
    private void askFor(PermissionRequest request) {
        if (!sameOrigin(request.getOrigin())) { request.deny(); return; }
        List<String> need = new ArrayList<>();
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r) && checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.CAMERA);
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r) && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.RECORD_AUDIO);
        }
        if (need.isEmpty()) { grantAllowed(request); return; }
        if (pending != null) pending.deny();
        pending = request;
        requestPermissions(need.toArray(new String[0]), PERMS);
    }

    private void grantAllowed(PermissionRequest request) {
        List<String> ok = new ArrayList<>();
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r) && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) ok.add(r);
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r) && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) ok.add(r);
        }
        if (ok.isEmpty()) request.deny(); else request.grant(ok.toArray(new String[0]));
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        if (code == PERMS && pending != null) { grantAllowed(pending); pending = null; }
        if (code == GEO && geoPending != null) {
            boolean ok = false;
            for (int r : results) ok |= r == PackageManager.PERMISSION_GRANTED;
            geoPending.invoke(geoOrigin, ok, false);
            geoPending = null;
            geoOrigin = null;
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (web != null) web.saveState(out);
    }

    @Override
    public void onBackPressed() {
        // Keep the app (and any call in progress) alive in the background, as a messenger should,
        // instead of finishing the activity and orphaning the page.
        // The page steps back first (sheet, dialog, chat, sub-screen); only at the chat list does Back
        // leave the app.
        if (web == null) { moveTaskToBack(true); return; }
        web.evaluateJavascript("(window.fabricBack && window.fabricBack()) === true", (handled) -> {
            if ("true".equals(handled)) return;
            if (web != null && web.canGoBack()) web.goBack(); else moveTaskToBack(true);
        });
    }

    @Override
    protected void onPause() {
        if (ads != null) ads.pause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (ads != null) ads.resume();
    }

    @Override
    protected void onDestroy() {
        if (ads != null) ads.destroy();
        // A finished activity must not leave its page running: it would keep the microphone
        // and camera of an abandoned call open.
        if (web != null) {
            web.loadUrl("about:blank");
            ((FrameLayout) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
