package com.infinitum.fabric;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.view.View;
import android.widget.FrameLayout;

import com.google.ads.mediation.admob.AdMobAdapter;
import com.google.android.gms.ads.AdError;
import com.google.android.gms.ads.AdListener;
import com.google.android.gms.ads.AdRequest;
import com.google.android.gms.ads.AdSize;
import com.google.android.gms.ads.AdView;
import com.google.android.gms.ads.FullScreenContentCallback;
import com.google.android.gms.ads.LoadAdError;
import com.google.android.gms.ads.MobileAds;
import com.google.android.gms.ads.interstitial.InterstitialAd;
import com.google.android.gms.ads.interstitial.InterstitialAdLoadCallback;
import com.google.android.ump.ConsentRequestParameters;
import com.google.android.ump.UserMessagingPlatform;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Banner for Status and public channels only. The strip stays gone until an ad has loaded,
 * and it is hidden again when consent is refused or the load fails. Same consent flow as VEIL.
 * Leaving Status or a public channel is the break where a paced interstitial may show
 * (off when the build has no interstitial unit). Never over chats.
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
    private final InterstitialPacer pacer = new InterstitialPacer();
    private InterstitialAd interstitial;
    private boolean interstitialLoading = false;

    public Ads(Activity activity, View strip, FrameLayout slot) {
        this.activity = activity;
        this.strip = strip;
        this.slot = slot;
        strip.setVisibility(View.GONE);
    }

    /** The page is on Status or a public channel. */
    public void onPlace(boolean show) {
        boolean left = wanted && !show;
        wanted = show;
        if (!show) {
            strip.setVisibility(View.GONE);
            if (left) showInterstitial();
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
            if (wanted && banner != null) strip.setVisibility(View.VISIBLE);
            return;
        }
        new Thread(() -> MobileAds.initialize(activity, status -> { })).start();
        activity.runOnUiThread(() -> { loadBanner(); loadInterstitial(); });
    }

    private AdRequest request() {
        AdRequest.Builder req = new AdRequest.Builder();
        if (npa) {
            Bundle extras = new Bundle();
            extras.putString("npa", "1");
            req.addNetworkExtrasBundle(AdMobAdapter.class, extras);
        }
        return req.build();
    }

    private static boolean usable(String unit) {
        return unit != null && unit.startsWith("ca-app-pub-") && unit.contains("/");
    }

    private void loadInterstitial() {
        if (!usable(BuildConfig.ADMOB_INTERSTITIAL_ID) || !started.get()) return;
        if (interstitial != null || interstitialLoading || activity.isFinishing() || activity.isDestroyed()) return;
        interstitialLoading = true;
        InterstitialAd.load(activity, BuildConfig.ADMOB_INTERSTITIAL_ID, request(), new InterstitialAdLoadCallback() {
            @Override public void onAdLoaded(InterstitialAd ad) { interstitial = ad; interstitialLoading = false; }
            @Override public void onAdFailedToLoad(LoadAdError error) {
                interstitialLoading = false;
                Log.w(TAG, "interstitial not loaded: " + error.getCode() + " " + error.getMessage());
            }
        });
    }

    private void showInterstitial() {
        InterstitialAd ad = interstitial;
        if (ad == null) { loadInterstitial(); return; }
        if (!pacer.allowed() || activity.isFinishing() || activity.isDestroyed()) return;
        interstitial = null;
        ad.setFullScreenContentCallback(new FullScreenContentCallback() {
            @Override public void onAdShowedFullScreenContent() { pacer.recordShown(); }
            @Override public void onAdDismissedFullScreenContent() { loadInterstitial(); }
            @Override public void onAdFailedToShowFullScreenContent(AdError error) {
                Log.w(TAG, "interstitial not shown: " + error.getCode() + " " + error.getMessage());
                loadInterstitial();
            }
        });
        ad.show(activity);
    }

    private void loadBanner() {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        AdView ad = new AdView(activity);
        ad.setAdUnitId(BuildConfig.ADMOB_BANNER_ID);
        ad.setAdSize(AdSize.BANNER);
        ad.setAdListener(new AdListener() {
            @Override public void onAdLoaded() { strip.setVisibility(wanted ? View.VISIBLE : View.GONE); }
            @Override public void onAdFailedToLoad(LoadAdError error) {
                Log.w(TAG, "banner not loaded: " + error.getCode() + " " + error.getMessage());
                strip.setVisibility(View.GONE);
            }
        });
        banner = ad;
        slot.removeAllViews();
        slot.addView(ad);
        ad.loadAd(request());
    }

    public void pause() { if (banner != null) banner.pause(); }
    public void resume() { if (banner != null) banner.resume(); }
    public void destroy() {
        if (banner != null) banner.destroy();
        banner = null;
        interstitial = null;
    }
}
