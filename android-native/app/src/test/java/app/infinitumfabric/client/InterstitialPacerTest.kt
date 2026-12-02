package app.infinitumfabric.client

import app.infinitumfabric.client.ads.AdUnits
import app.infinitumfabric.client.ads.InterstitialPacer
import app.infinitumfabric.client.ads.TestAdUnits
import app.infinitumfabric.client.ads.adFree
import app.infinitumfabric.client.data.BillingEntitlement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class InterstitialPacerTest {
    private var now = 1_000_000L
    private fun pacer() = InterstitialPacer(clock = { now }, firstAfterMs = 120_000, minGapMs = 600_000, perSession = 2)

    @Test
    fun notInTheFirstMinutesOfASession() {
        val p = pacer()
        assertFalse(p.allowed())
        now += 119_999
        assertFalse(p.allowed())
        now += 1
        assertTrue(p.allowed())
    }

    @Test
    fun spacedAndCappedPerSession() {
        val p = pacer()
        now += 120_000
        assertTrue(p.allowed())
        p.recordShown()
        now += 599_999
        assertFalse(p.allowed())
        now += 1
        assertTrue(p.allowed())
        p.recordShown()
        now += 10 * 600_000
        assertFalse(p.allowed()) // cap of 2 reached
    }

    @Test
    fun debugBuildsUseTestUnitsAndReleaseBuildsNever() {
        if (BuildConfig.DEBUG) {
            assertEquals(TestAdUnits.BANNER, AdUnits.banner)
            assertEquals(TestAdUnits.INTERSTITIAL, AdUnits.interstitial)
        } else {
            assertFalse(AdUnits.banner.startsWith("ca-app-pub-3940256099942544/"))
            assertFalse(AdUnits.interstitial.startsWith("ca-app-pub-3940256099942544/"))
        }
        assertFalse(AdUnits.usable(""))
        assertFalse(AdUnits.usable("ca-app-pub-3940256099942544~3347511713")) // an app id is not a unit
    }

    @Test
    fun paidPlansSeeNoAds() {
        assertFalse(adFree(null))
        assertTrue(adFree(BillingEntitlement("fabric_personal", "active", 1)))
        assertTrue(adFree(BillingEntitlement("fabric_business", "trialing", 5)))
        assertTrue(adFree(BillingEntitlement("fabric_personal", "past_due", 1)))
        assertFalse(adFree(BillingEntitlement("fabric_personal", "canceled", 1)))
        assertFalse(adFree(BillingEntitlement("fabric_free", "active", 1)))
        assertFalse(adFree(BillingEntitlement("veil_plus", "active", 1)))
    }
}
