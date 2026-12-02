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

    private val OPEN = HrvstUsage.appOpen("0.1.0")

    private fun usage(https: Boolean = false) = HrvstUsage(server.url("/").toString(), requireHttps = https)

    @Test
    fun recordOnceThenEvents() {
        val u = usage()
        assertTrue(u.track("tok", "app.open", OPEN))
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
        u.track("a", "app.open", OPEN)
        u.track("b", "app.open", OPEN)
        assertEquals(2, seen.count { it.path == "/v1/usage/consents" })
    }

    @Test
    fun nothingWhenOffUnlistedOrPlainHttp() {
        assertFalse(usage().track("tok", "message.read"))
        assertFalse(usage().track("", "app.open", OPEN))
        assertFalse(usage(https = true).track("tok", "app.open", OPEN)) // mock server is http
        enabled = false
        assertFalse(usage().track("tok", "app.open", OPEN))
        assertTrue(seen.isEmpty())
    }

    @Test
    fun eventKeepsOnlyListedValues() {
        assertNull(HrvstUsage.event("contacts.sync"))
        assertFalse(HrvstUsage.event("message.send", mapOf("kind" to "alice@example.com"))!!.has("props"))
        assertEquals(true, HrvstUsage.event("call.start", mapOf("video" to true))!!.getJSONObject("props").getBoolean("video"))
        assertEquals("conversation", screenName(Screen.Conversation("alice")))
    }

    @Test
    fun appOpenCarriesThePlatformHrvstRequires() {
        assertNull("no platform, not sent (HRVST would drop it)", HrvstUsage.event("app.open"))
        val ev = HrvstUsage.event("app.open", OPEN + ("model" to "KM4") + ("app_version" to "0.1.0 beta"))!!
        val props = ev.getJSONObject("props")
        assertEquals("android", props.getString("platform"))
        assertEquals("android", props.getString("os"))
        assertFalse("device model never leaves", props.has("model"))
        assertFalse("bad version dropped", props.has("app_version"))
        assertEquals("0.1.0", HrvstUsage.event("app.open", OPEN)!!.getJSONObject("props").getString("app_version"))
    }

    private fun names(req: RecordedRequest): List<String> {
        val arr = JSONObject(req.body.readUtf8()).getJSONArray("events")
        return (0 until arr.length()).map { arr.getJSONObject(it).getString("name") }
    }

    @Test
    fun failedBatchWaitsAndGoesWithTheNext() {
        val u = usage()
        eventsStatus = 503
        assertFalse(u.track("tok", "app.open", OPEN))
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
        assertFalse(u.track("tok", "app.open", OPEN))
        assertEquals(0, u.pending)
    }

    @Test
    fun queueIsCappedAndNeverCrossesPeople() {
        val u = usage()
        eventsStatus = 503
        repeat(HrvstUsage.MAX_WAITING + 5) { u.track("a", "app.open", OPEN) }
        assertEquals(HrvstUsage.MAX_WAITING, u.pending)
        u.track("b", "app.open", OPEN)
        assertEquals(1, u.pending) // a's actions are not sent under b's token
        u.clear()
        assertEquals(0, u.pending)
    }

    private class MemStore(var value: String? = null) : HrvstUsage.QueueStore {
        override fun load() = value
        override fun save(value: String?) { this.value = value }
    }

    private fun jwt(sub: String?) = "h." + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(
        (if (sub == null) "{}" else JSONObject().put("sub", sub).toString()).toByteArray()) + ".s"

    @Test
    fun ownerIsAHashOfTheSubjectNeverTheId() {
        val a = HrvstUsage.ownerOf(jwt("cid_alice_123"))!!
        assertTrue(Regex("^o[0-9a-f]{16}$").matches(a))
        assertEquals(a, HrvstUsage.ownerOf(jwt("cid_alice_123")))
        assertFalse(a == HrvstUsage.ownerOf(jwt("cid_bob_456")))
        assertFalse(a.contains("alice"))
        assertNull(HrvstUsage.ownerOf("opaque"))
        assertNull(HrvstUsage.ownerOf(jwt(null)))
    }

    @Test
    fun ownerMatchesTheWebClientsHash() {
        // Values from public/hrvst-boot.js hrvstOwner(), so both clients key the queue alike.
        assertEquals("o6170a52b0025aec1", HrvstUsage.ownerOf(jwt("cid_alice_123")))
        assertEquals("o03de63afa9c99421", HrvstUsage.ownerOf(jwt("Ünïcødé-用户")))
    }

    @Test
    fun unsentEventsSurviveARestartForTheSamePersonOnly() {
        val disk = MemStore()
        val alice = jwt("cid_alice")
        eventsStatus = 503
        val first = HrvstUsage(server.url("/").toString(), requireHttps = false, store = disk)
        first.track(alice, "tab.open", mapOf("tab" to "chats"))
        assertTrue(disk.value!!.contains(HrvstUsage.ownerOf(alice)!!))
        assertFalse(disk.value!!.contains("cid_alice"))

        // Next launch, same person: the saved event goes first, with its original id.
        eventsStatus = 200
        val savedEid = JSONObject(disk.value!!).getJSONArray("events").getJSONObject(0).getString("eid")
        val second = HrvstUsage(server.url("/").toString(), requireHttps = false, store = disk)
        assertTrue(second.track(alice, "app.open", OPEN))
        val last = JSONObject(seen.last { it.path == "/v1/usage/events" }.body.readUtf8()).getJSONArray("events")
        assertEquals(listOf("tab.open", "app.open"), (0 until last.length()).map { last.getJSONObject(it).getString("name") })
        assertEquals(savedEid, last.getJSONObject(0).getString("eid"))
        assertNull(disk.value)
    }

    @Test
    fun anotherPersonsSavedEventsAreDropped() {
        val disk = MemStore()
        eventsStatus = 503
        HrvstUsage(server.url("/").toString(), requireHttps = false, store = disk).track(jwt("cid_alice"), "tab.open", mapOf("tab" to "chats"))
        eventsStatus = 200
        val bob = HrvstUsage(server.url("/").toString(), requireHttps = false, store = disk)
        assertTrue(bob.track(jwt("cid_bob"), "app.open", OPEN))
        val last = JSONObject(seen.last { it.path == "/v1/usage/events" }.body.readUtf8()).getJSONArray("events")
        assertEquals(1, last.length())
        assertEquals("app.open", last.getJSONObject(0).getString("name"))
    }

    @Test
    fun oldOrForeignSavedEventsAreDroppedAndClearEmptiesTheStore() {
        val old = java.time.Instant.now().minusSeconds(8L * 24 * 3600).toString()
        val owner = HrvstUsage.ownerOf(jwt("cid_alice"))
        val disk = MemStore(JSONObject().put("owner", owner).put("events", org.json.JSONArray()
            .put(JSONObject().put("name", "tab.open").put("at", old).put("eid", "x"))
            .put(JSONObject().put("name", "message.read").put("at", java.time.Instant.now().toString()).put("eid", "y"))).toString())
        HrvstUsage(server.url("/").toString(), requireHttps = false, store = disk)
        assertNull(disk.value)

        eventsStatus = 503
        val u = HrvstUsage(server.url("/").toString(), requireHttps = false, store = disk)
        u.track(jwt("cid_alice"), "tab.open", mapOf("tab" to "chats"))
        assertTrue(disk.value != null)
        u.clear()
        assertNull(disk.value)
    }

    @Test
    fun tokenWithoutSubjectKeepsNothingOnTheDevice() {
        val disk = MemStore()
        eventsStatus = 503
        HrvstUsage(server.url("/").toString(), requireHttps = false, store = disk).track("opaque", "tab.open", mapOf("tab" to "chats"))
        assertNull(disk.value)
    }
}
