package app.infinitumfabric.client.ads

import android.app.Activity
import android.util.Log
import com.google.android.gms.ads.AdError
import com.google.android.gms.ads.FullScreenContentCallback
import com.google.android.gms.ads.LoadAdError
import com.google.android.gms.ads.interstitial.InterstitialAd
import com.google.android.gms.ads.interstitial.InterstitialAdLoadCallback

/**
 * Full-screen ad at a natural break: when someone leaves Status or the public channels.
 * Never over chats. Paced by [InterstitialPacer]; off when the build has no interstitial unit.
 */
object Interstitials {
    private const val TAG = "FabricAds"
    private val pacer = InterstitialPacer()
    private var ad: InterstitialAd? = null
    private var loading = false

    /** Load one ahead of time, so leaving a feed never waits on the network. */
    fun preload(activity: Activity) {
        val unit = AdUnits.interstitial
        if (!AdUnits.usable(unit)) return
        AdConsent.whenReady(activity) {
            if (ad != null || loading || activity.isFinishing || activity.isDestroyed) return@whenReady
            loading = true
            InterstitialAd.load(activity, unit, AdConsent.request(), object : InterstitialAdLoadCallback() {
                override fun onAdLoaded(loaded: InterstitialAd) { ad = loaded; loading = false }
                override fun onAdFailedToLoad(error: LoadAdError) {
                    loading = false
                    Log.w(TAG, "interstitial not loaded: ${error.code} ${error.message}")
                }
            })
        }
    }

    /** Someone left an ad place. Shows the loaded ad if the pacer allows. */
    fun onLeftAdPlace(activity: Activity) {
        if (activity.isFinishing || activity.isDestroyed || activity.isChangingConfigurations) return
        val ready = ad ?: return preload(activity)
        if (!pacer.allowed()) return
        ad = null
        ready.fullScreenContentCallback = object : FullScreenContentCallback() {
            override fun onAdShowedFullScreenContent() = pacer.recordShown()
            override fun onAdDismissedFullScreenContent() = preload(activity)
            override fun onAdFailedToShowFullScreenContent(error: AdError) {
                Log.w(TAG, "interstitial not shown: ${error.code} ${error.message}")
            }
        }
        activity.window.decorView.post { if (!activity.isFinishing) ready.show(activity) }
    }
}
