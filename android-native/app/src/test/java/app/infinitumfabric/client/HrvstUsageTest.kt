package app.infinitumfabric.client

import app.infinitumfabric.client.data.HrvstUsage
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class HrvstUsageTest {
    private val server = MockWebServer()
    private var enabled = true
    private val seen = mutableListOf<RecordedRequest>()
    private var eventsStatus = 200

    @Before
    fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/hrvst") {
                    val cfg = if (enabled) {
                        JSONObject().put("enabled", true).put("app", "fabric").put("endpoint", server.url("/v1/usage").toString())
                    } else JSONObject().put("enabled", false)
                    return MockResponse().setBody(cfg.toString())
                }
                seen += request
                if (request.path == "/v1/usage/events") return MockResponse().setResponseCode(eventsStatus).setBody("{}")
                return MockResponse().setBody("{}")
            }
        }
        server.start()
    }

    @After
    fun stop() = server.shutdown()

    private fun usage(https: Boolean = false) = HrvstUsage(server.url("/").toString(), requireHttps = https)

    @Test
    fun recordOnceThenEvents() {
        val u = usage()
        assertTrue(u.track("tok", "app.open"))
        assertTrue(u.track("tok", "tab.open", mapOf("tab" to "chats", "handle" to "alice")))
        assertEquals(listOf("/v1/usage/consents", "/v1/usage/events", "/v1/usage/events"), seen.map { it.path })
        assertEquals("Bearer tok", seen[0].getHeader("Authorization"))
        assertEquals("fabric", JSONObject(seen[0].body.readUtf8()).getString("app"))
        seen[1].body.readUtf8()
        val ev = JSONObject(seen[2].body.readUtf8()).getJSONArray("events").getJSONObject(0)
        assertEquals("tab.open", ev.getString("name"))
        assertEquals("chats", ev.getJSONObject("props").getString("tab"))
        assertFalse(ev.getJSONObject("props").has("handle"))
    }

    @Test
    fun newTokenCreatesTheRecordAgain() {
        val u = usage()
        u.track("a", "app.open")
        u.track("b", "app.open")
        assertEquals(2, seen.count { it.path == "/v1/usage/consents" })
    }

    @Test
    fun nothingWhenOffUnlistedOrPlainHttp() {
        assertFalse(usage().track("tok", "message.read"))
        assertFalse(usage().track("", "app.open"))
        assertFalse(usage(https = true).track("tok", "app.open")) // mock server is http
        enabled = false
        assertFalse(usage().track("tok", "app.open"))
        assertTrue(seen.isEmpty())
    }

    @Test
    fun eventKeepsOnlyListedValues() {
        assertNull(HrvstUsage.event("contacts.sync"))
        assertFalse(HrvstUsage.event("message.send", mapOf("kind" to "alice@example.com"))!!.has("props"))
        assertEquals(true, HrvstUsage.event("call.start", mapOf("video" to true))!!.getJSONObject("props").getBoolean("video"))
        assertEquals("conversation", screenName(Screen.Conversation("alice")))
    }

    private fun names(req: RecordedRequest): List<String> {
        val arr = JSONObject(req.body.readUtf8()).getJSONArray("events")
        return (0 until arr.length()).map { arr.getJSONObject(it).getString("name") }
    }

    @Test
    fun failedBatchWaitsAndGoesWithTheNext() {
        val u = usage()
        eventsStatus = 503
        assertFalse(u.track("tok", "app.open"))
        assertFalse(u.track("tok", "tab.open", mapOf("tab" to "chats")))
        assertEquals(2, u.pending)
        eventsStatus = 200
        assertTrue(u.track("tok", "tab.open", mapOf("tab" to "plan")))
        assertEquals(0, u.pending)
        val events = seen.filter { it.path == "/v1/usage/events" }
        assertEquals(listOf("app.open", "tab.open", "tab.open"), names(events.last()))
    }

    @Test
    fun malformedBatchIsDropped() {
        val u = usage()
        eventsStatus = 400
        assertFalse(u.track("tok", "app.open"))
        assertEquals(0, u.pending)
    }

    @Test
    fun queueIsCappedAndNeverCrossesPeople() {
        val u = usage()
        eventsStatus = 503
        repeat(HrvstUsage.MAX_WAITING + 5) { u.track("a", "app.open") }
        assertEquals(HrvstUsage.MAX_WAITING, u.pending)
        u.track("b", "app.open")
        assertEquals(1, u.pending) // a's actions are not sent under b's token
        u.clear()
        assertEquals(0, u.pending)
    }
}
