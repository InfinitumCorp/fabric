package app.infinitumfabric.client.data

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.concurrent.TimeUnit

/**
 * FabriC++ usage for the person's Infinitum user file at HRVST, following the official
 * collector's API (InfinitumCorp/hrvst src/collector/hrvst-usage.js, README "Usage"):
 * POST /v1/usage/consents { app } creates the collection record, POST /v1/usage/events sends.
 * No switch. Nothing runs unless the relay's /api/hrvst names an https server
 * (FABRIC_HRVST_URL) and a Cumulus ID token is on the device.
 *
 * Only an event from [EVENTS] and its listed coarse values are sent: never message text,
 * handles, contacts or numbers.
 */
class HrvstUsage(
    val relay: String,
    private val http: OkHttpClient = OkHttpClient.Builder().callTimeout(8, TimeUnit.SECONDS).build(),
    /** Tests point this at a plain-http mock server. */
    private val requireHttps: Boolean = true,
) {
    private val base = relay.trimEnd('/')
    private val json = "application/json".toMediaType()
    private var config: Pair<String, String>? = null // endpoint, app
    private var recordFor: String? = null // the token the collection record was created with

    /** Sends one event now. Call off the main thread. Returns false when nothing was sent. */
    @Synchronized
    fun track(token: String, name: String, props: Map<String, Any> = emptyMap()): Boolean {
        if (token.isBlank()) return false
        val event = event(name, props) ?: return false
        val (endpoint, app) = config ?: loadConfig() ?: return false
        if (recordFor != token) {
            if (!post(endpoint, "/consents", token, JSONObject().put("app", app))) return false
            recordFor = token
        }
        event.put("at", Instant.now().toString())
        return post(endpoint, "/events", token, JSONObject().put("app", app).put("events", JSONArray().put(event)))
    }

    private fun loadConfig(): Pair<String, String>? {
        val cfg = http.newCall(Request.Builder().url("$base/api/hrvst").build()).execute().use { res ->
            if (!res.isSuccessful) return null
            JSONObject(res.body?.string().orEmpty())
        }
        if (!cfg.optBoolean("enabled")) return null
        val endpoint = cfg.optString("endpoint").trimEnd('/')
        if (requireHttps && !endpoint.startsWith("https://")) return null
        if (endpoint.isEmpty()) return null
        return (endpoint to cfg.optString("app", "fabric")).also { config = it }
    }

    private fun post(endpoint: String, path: String, token: String, body: JSONObject): Boolean {
        val req = Request.Builder()
            .url("$endpoint$path")
            .header("Authorization", "Bearer $token")
            .post(body.toString().toRequestBody(json))
            .build()
        return http.newCall(req).execute().use { it.isSuccessful }
    }

    companion object {
        private val TAB = Regex("^[a-z][a-z0-9_-]{0,23}$")
        private val KIND = Regex("^(text|photo|video|file|voice|sticker)$")

        /** The events this app records and the property each may carry. */
        val EVENTS: Map<String, Map<String, (Any) -> Boolean>> = mapOf(
            "app.open" to emptyMap(),
            "tab.open" to mapOf("tab" to { v: Any -> v is String && TAB.matches(v) }),
            "message.send" to mapOf("kind" to { v: Any -> v is String && KIND.matches(v) }),
            "call.start" to mapOf("video" to { v: Any -> v is Boolean }),
        )

        /** The event as sent, or null when [name] is not listed. Unlisted or bad values are dropped. */
        fun event(name: String, props: Map<String, Any> = emptyMap()): JSONObject? {
            val spec = EVENTS[name] ?: return null
            val out = JSONObject().put("name", name)
            val kept = JSONObject()
            for ((key, ok) in spec) props[key]?.takeIf(ok)?.let { kept.put(key, it) }
            if (kept.length() > 0) out.put("props", kept)
            return out
        }
    }
}
