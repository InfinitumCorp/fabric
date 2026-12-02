package app.infinitumfabric.client.ads

import android.app.Activity
import android.os.Bundle
import android.util.Log
import com.google.ads.mediation.admob.AdMobAdapter
import com.google.android.gms.ads.AdRequest
import com.google.android.gms.ads.MobileAds
import com.google.android.ump.ConsentRequestParameters
import com.google.android.ump.UserMessagingPlatform

/**
 * One consent flow (Google UMP) for every ad format. Ads are requested only once consent
 * allows it; if the consent service can't be reached, only non-personalized ads are asked
 * for. Everything here runs on the main thread.
 */
object AdConsent {
    private const val TAG = "FabricAds"
    private var asked = false
    private var ready = false
    private var npa = false
    private val waiting = mutableListOf<() -> Unit>()

    /** Runs [block] once ads may be requested; never if ads are off or consent is refused. */
    fun whenReady(activity: Activity, block: () -> Unit) {
        if (!AdUnits.enabled) return
        if (ready) return block()
        waiting += block
        if (asked) return
        asked = true
        val consent = UserMessagingPlatform.getConsentInformation(activity)
        consent.requestConsentInfoUpdate(
            activity,
            ConsentRequestParameters.Builder().build(),
            {
                UserMessagingPlatform.loadAndShowConsentFormIfRequired(activity) { e ->
                    if (e != null) Log.w(TAG, "consent form: ${e.message}")
                    if (consent.canRequestAds()) start(activity, personalizedOk = true)
                    else { waiting.clear(); asked = false }
                }
            },
            { e ->
                Log.w(TAG, "consent service unreachable (${e.message}); non-personalized ads only")
                start(activity, personalizedOk = consent.canRequestAds())
            },
        )
        // consent from an earlier session is enough to start now
        if (consent.canRequestAds()) start(activity, personalizedOk = true)
    }

    fun request(): AdRequest {
        val req = AdRequest.Builder()
        if (npa) req.addNetworkExtrasBundle(AdMobAdapter::class.java, Bundle().apply { putString("npa", "1") })
        return req.build()
    }

    private fun start(activity: Activity, personalizedOk: Boolean) {
        if (ready) return
        ready = true
        npa = !personalizedOk
        val app = activity.applicationContext
        Thread { MobileAds.initialize(app) {} }.start()
        val run = waiting.toList()
        waiting.clear()
        run.forEach { it() }
    }
}
