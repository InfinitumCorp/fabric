package com.infinitum.fabric;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.view.View;
import android.widget.FrameLayout;

import com.google.ads.mediation.admob.AdMobAdapter;
import com.google.android.gms.ads.AdListener;
import com.google.android.gms.ads.AdRequest;
import com.google.android.gms.ads.AdSize;
import com.google.android.gms.ads.AdView;
import com.google.android.gms.ads.LoadAdError;
import com.google.android.gms.ads.MobileAds;
import com.google.android.ump.ConsentRequestParameters;
import com.google.android.ump.UserMessagingPlatform;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Banner for Status and public channels only. The strip stays gone until an ad has loaded,
 * and it is hidden again when consent is refused or the load fails. Same consent flow as VEIL.
 */
public final class Ads {
    private static final String TAG = "FabricAds";
    private final Activity activity;
    private final View strip;
    private final FrameLayout slot;
    private AdView banner;
    private final AtomicBoolean started = new AtomicBoolean(false);
    private volatile boolean npa = false;
    private boolean wanted = false;
    private boolean loaded = false; // the current banner has an ad to show
    private boolean failed = false; // the current banner's last load failed

    public Ads(Activity activity, View strip, FrameLayout slot) {
        this.activity = activity;
        this.strip = strip;
        this.slot = slot;
        strip.setVisibility(View.GONE);
    }

    /** The page is on Status or a public channel. */
    public void onPlace(boolean show) {
        wanted = show;
        if (!show) {
            strip.setVisibility(View.GONE);
            return;
        }
        start();
    }

    private void start() {
        var consent = UserMessagingPlatform.getConsentInformation(activity);
        consent.requestConsentInfoUpdate(activity, new ConsentRequestParameters.Builder().build(), () ->
            UserMessagingPlatform.loadAndShowConsentFormIfRequired(activity, e -> {
                if (e != null) Log.w(TAG, "consent form: " + e.getMessage());
                if (consent.canRequestAds()) startSdk();
                else strip.setVisibility(View.GONE);
            }), e -> {
            Log.w(TAG, "consent service unreachable (" + e.getMessage() + "); non-personalized ads only");
            if (!consent.canRequestAds()) npa = true;
            startSdk();
        });
        if (consent.canRequestAds()) startSdk();
    }

    private void startSdk() {
        if (!started.compareAndSet(false, true)) {
            if (!wanted) return;
            // only a banner with an ad shows the strip; one whose load failed (offline, no fill) is
            // loaded again on the next visit instead of showing an empty strip
            if (loaded) strip.setVisibility(View.VISIBLE);
            else if (failed) activity.runOnUiThread(this::loadBanner);
            return;
        }
        new Thread(() -> MobileAds.initialize(activity, status -> { })).start();
        activity.runOnUiThread(this::loadBanner);
    }

    private void loadBanner() {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        if (banner != null) banner.destroy();
        loaded = false;
        failed = false;
        AdView ad = new AdView(activity);
        ad.setAdUnitId(BuildConfig.ADMOB_BANNER_ID);
        ad.setAdSize(AdSize.BANNER);
        ad.setAdListener(new AdListener() {
            @Override public void onAdLoaded() {
                if (banner != ad) return;
                loaded = true;
                strip.setVisibility(wanted ? View.VISIBLE : View.GONE);
            }
            @Override public void onAdFailedToLoad(LoadAdError error) {
                if (banner != ad) return;
                failed = true;
                Log.w(TAG, "banner not loaded: " + error.getCode() + " " + error.getMessage());
                strip.setVisibility(View.GONE);
            }
        });
        banner = ad;
        slot.removeAllViews();
        slot.addView(ad);
        AdRequest.Builder req = new AdRequest.Builder();
        if (npa) {
            Bundle extras = new Bundle();
            extras.putString("npa", "1");
            req.addNetworkExtrasBundle(AdMobAdapter.class, extras);
        }
        ad.loadAd(req.build());
    }

    public void pause() { if (banner != null) banner.pause(); }
    public void resume() { if (banner != null) banner.resume(); }
    public void destroy() {
        if (banner != null) banner.destroy();
        banner = null;
        loaded = false;
    }
}
