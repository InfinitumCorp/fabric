package app.infinitumfabric.client.ui

import android.app.Activity
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.activity.compose.LocalActivity
import androidx.compose.ui.viewinterop.AndroidView
import app.infinitumfabric.client.ads.AdConsent
import app.infinitumfabric.client.ads.AdUnits
import app.infinitumfabric.client.ads.Interstitials
import com.google.android.gms.ads.AdListener
import com.google.android.gms.ads.AdSize
import com.google.android.gms.ads.AdView
import com.google.android.gms.ads.LoadAdError

/**
 * Banner for Status and public channels. Hidden until an ad loads, and hidden if ads are
 * off, consent is refused or the load fails. Not used on chats. Leaving the screen is the
 * break where an interstitial may show.
 */
@Composable
fun FabricAdBanner() {
    val activity = LocalActivity.current ?: return
    if (!AdUnits.enabled) return
    val holder = remember { FrameLayout(activity) }
    DisposableEffect(activity) {
        var banner: AdView? = null
        if (AdUnits.usable(AdUnits.banner)) {
            AdConsent.whenReady(activity) { if (banner == null) banner = load(activity, holder) }
        }
        Interstitials.preload(activity)
        onDispose {
            banner?.destroy()
            Interstitials.onLeftAdPlace(activity)
        }
    }
    AndroidView(factory = { holder })
}

private fun load(activity: Activity, slot: FrameLayout): AdView? {
    if (activity.isFinishing || activity.isDestroyed) return null
    val ad = AdView(activity).apply {
        adUnitId = AdUnits.banner
        setAdSize(AdSize.BANNER)
        layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        )
        visibility = View.GONE
        adListener = object : AdListener() {
            override fun onAdLoaded() { visibility = View.VISIBLE }
            override fun onAdFailedToLoad(error: LoadAdError) {
                Log.w("FabricAds", "banner not loaded: ${error.code} ${error.message}")
                visibility = View.GONE
            }
        }
    }
    slot.removeAllViews()
    slot.addView(ad)
    ad.loadAd(AdConsent.request())
    return ad
}
