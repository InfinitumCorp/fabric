package app.infinitumfabric.client

import app.infinitumfabric.client.data.ApiRoutes
import app.infinitumfabric.client.data.hrvstEndpoint
import app.infinitumfabric.client.data.hrvstRelayTrusted
import app.infinitumfabric.client.data.shareHrvst
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HrvstShareTest {
    @Test
    fun onlyTheBuiltInRelayMayNameTheHrvstServer() {
        assertTrue(hrvstRelayTrusted(ApiRoutes.DEFAULT_BASE_URL))
        assertTrue(hrvstRelayTrusted(ApiRoutes.DEFAULT_BASE_URL + "/"))
        assertFalse(hrvstRelayTrusted("https://relay.example.com"))
        assertFalse(hrvstRelayTrusted("https://relay.infinitumfabric.app.evil.example"))
    }

    @Test
    fun endpointMustBeAPlainHttpsAddress() {
        assertEquals("https://hrvst.example/v1/usage", hrvstEndpoint("https://hrvst.example/v1/usage/"))
        assertNull(hrvstEndpoint("http://hrvst.example/v1/usage"))
        assertNull(hrvstEndpoint("https://user:pw@hrvst.example/v1/usage"))
        assertNull(hrvstEndpoint("https:///v1/usage"))
        assertNull(hrvstEndpoint("https://hrvst.example/a b"))
        assertNull(hrvstEndpoint("https://hrvst.example/v1/usage?x=1"))
        assertNull(hrvstEndpoint("https://hrvst.example/v1/usage#x"))
    }

    @Test
    fun aCustomRelayNeverReceivesOrRedirectsTheToken() {
        val server = MockWebServer()
        server.start()
        server.enqueue(MockResponse().setBody("""{"enabled":true,"endpoint":"${server.url("/v1/usage")}"}"""))
        try {
            shareHrvst(server.url("/").toString(), "secret-token")
            assertEquals(0, server.requestCount)
        } finally {
            server.shutdown()
        }
    }
}
