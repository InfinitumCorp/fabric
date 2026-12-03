package app.infinitumfabric.client

import app.infinitumfabric.client.domain.StoreRules
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class StoreRulesTest {
    @Test
    fun providersUrlUsesTheIssuerOrigin() {
        assertEquals(
            "https://id.cumuluscloud.app/api/auth/providers",
            StoreRules.providersUrl("https://id.cumuluscloud.app/realms/cumulus"),
        )
        assertEquals(
            "https://ru.id.cumuluscloud.app/api/auth/providers",
            StoreRules.providersUrl("https://ru.id.cumuluscloud.app/realms/cumulus"),
        )
    }

    @Test
    fun onlyGoogleAndAppleAreNamed() {
        val body = """[{"id":"google","label":"Google"},{"id":"apple","label":"Apple"},{"id":"github","label":"GitHub"}]"""
        assertEquals(listOf("google", "apple"), StoreRules.parseProviders(body))
        assertEquals(listOf("apple"), StoreRules.parseProviders("""{"providers":["Apple","apple","microsoft"]}"""))
        assertEquals(emptyList<String>(), StoreRules.parseProviders("not json"))
        assertEquals(emptyList<String>(), StoreRules.parseProviders("[]"))
    }

    @Test
    fun hintNamesWhatIsOffered() {
        assertEquals("Use your Cumulus ID account", StoreRules.signInHint(emptyList()))
        assertEquals("Use your Cumulus ID or Google account", StoreRules.signInHint(listOf("google")))
        assertEquals("Use your Cumulus ID, Google or Apple account", StoreRules.signInHint(listOf("google", "apple")))
    }

    @Test
    fun linksAreHttps() {
        assertTrue(StoreRules.PRIVACY_POLICY_URL.startsWith("https://"))
        assertTrue(StoreRules.ACCOUNT_DELETE_URL.endsWith("/account/delete"))
    }
}
