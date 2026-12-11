package app.infinitumfabric.client.ui

import android.app.Activity
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import app.infinitumfabric.client.BuildConfig
import com.google.ads.mediation.admob.AdMobAdapter
import com.google.android.gms.ads.AdListener
import com.google.android.gms.ads.AdRequest
import com.google.android.gms.ads.AdSize
import com.google.android.gms.ads.AdView
import com.google.android.gms.ads.LoadAdError
import com.google.android.gms.ads.MobileAds
import com.google.android.ump.ConsentRequestParameters
import com.google.android.ump.UserMessagingPlatform
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Banner for Status and public channels. Hidden until an ad loads, and hidden if consent
 * is refused or the load fails. Not used on chats.
 */
@Composable
fun FabricAdBanner() {
    val context = LocalContext.current
    val activity = context as? Activity ?: return
    val started = remember { AtomicBoolean(false) }
    val holder = remember { FrameLayout(activity) }
    DisposableEffect(activity) {
        // consent answers can arrive after the banner left the screen: load nothing then
        val disposed = AtomicBoolean(false)
        val consent = UserMessagingPlatform.getConsentInformation(activity)
        val startSdk = {
            if (!disposed.get() && started.compareAndSet(false, true)) {
                Thread { MobileAds.initialize(activity) {} }.start()
                activity.runOnUiThread { if (!disposed.get()) load(activity, holder, npa = !consent.canRequestAds()) }
            }
        }
        consent.requestConsentInfoUpdate(
            activity,
            ConsentRequestParameters.Builder().build(),
            {
                UserMessagingPlatform.loadAndShowConsentFormIfRequired(activity) {
                    if (consent.canRequestAds()) startSdk() else holder.visibility = View.GONE
                }
            },
            {
                Log.w("FabricAds", "consent service unreachable; non-personalized ads only")
                startSdk()
            },
        )
        if (consent.canRequestAds()) startSdk()
        onDispose {
            // an AdView left alive keeps refreshing (network, battery) and holds the activity
            disposed.set(true)
            started.set(false)
            for (i in 0 until holder.childCount) (holder.getChildAt(i) as? AdView)?.destroy()
            holder.removeAllViews()
        }
    }
    AndroidView(factory = { holder })
}

private fun load(activity: Activity, slot: FrameLayout, npa: Boolean) {
    if (activity.isFinishing || activity.isDestroyed) return
    val ad = AdView(activity).apply {
        adUnitId = BuildConfig.ADMOB_BANNER_ID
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
    for (i in 0 until slot.childCount) (slot.getChildAt(i) as? AdView)?.destroy()
    slot.removeAllViews()
    slot.addView(ad)
    val req = AdRequest.Builder()
    if (npa) req.addNetworkExtrasBundle(AdMobAdapter::class.java, Bundle().apply { putString("npa", "1") })
    ad.loadAd(req.build())
}
