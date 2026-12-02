package app.infinitumfabric.client.ads

import app.infinitumfabric.client.BuildConfig
import app.infinitumfabric.client.data.BillingEntitlement

/** Google's published sample units. They only ever serve test ads. */
object TestAdUnits {
    const val APP_ID = "ca-app-pub-3940256099942544~3347511713"
    const val BANNER = "ca-app-pub-3940256099942544/6300978111"
    const val INTERSTITIAL = "ca-app-pub-3940256099942544/1033173712"
}

/** The units this build uses. A blank unit means that format is off. */
object AdUnits {
    val enabled: Boolean get() = BuildConfig.ADS_ENABLED
    val banner: String get() = BuildConfig.ADMOB_BANNER_ID
    val interstitial: String get() = BuildConfig.ADMOB_INTERSTITIAL_ID
    fun usable(unit: String): Boolean = enabled && unit.startsWith("ca-app-pub-") && '/' in unit
}

/**
 * Paid FabriC++ plans see no ads, as on the web client (Plus never sees a sponsored post).
 * Past-due still counts as paid while Stripe retries the card.
 */
fun adFree(entitlement: BillingEntitlement?): Boolean {
    val e = entitlement ?: return false
    val paid = e.plan.startsWith("fabric_") && e.plan != "fabric_free"
    return paid && e.status.lowercase() in setOf("active", "trialing", "past_due")
}
