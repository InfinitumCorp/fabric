package app.infinitumfabric.client

import app.infinitumfabric.client.data.StoreLinks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AccountDeletionTest {
    @Test
    fun storeLinksAreHttps() {
        assertTrue(StoreLinks.isHttps(StoreLinks.PRIVACY_POLICY))
        assertTrue(StoreLinks.isHttps(StoreLinks.DELETE_ACCOUNT))
        assertTrue(StoreLinks.DELETE_ACCOUNT.endsWith("/account/delete"))
    }

    @Test
    fun deleteAsksFirstThenSignsOutAndOpensTheDeletionPage() {
        val model = FabricViewModel()
        assertFalse(model.confirmingDelete)
        model.askDeleteAccount()
        assertTrue(model.confirmingDelete)
        model.cancelDeleteAccount()
        assertFalse(model.confirmingDelete)
        assertNull(model.browserUrl)

        model.askDeleteAccount()
        model.deleteAccount()
        assertFalse(model.confirmingDelete)
        assertFalse(model.signedIn)
        assertEquals(StoreLinks.DELETE_ACCOUNT, model.browserUrl)
    }

    @Test
    fun privacyPolicyOpensTheLiveLink() {
        val model = FabricViewModel()
        model.openPrivacyPolicy()
        assertEquals(StoreLinks.PRIVACY_POLICY, model.browserUrl)
    }
}
