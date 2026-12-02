package app.infinitumfabric.client.data

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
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

    /** Events not yet accepted (offline, server busy), oldest first; at most [MAX_WAITING]. */
    private val waiting = ArrayDeque<JSONObject>()
    private var waitingFor: String? = null // the token the waiting events were recorded under

    /** Events waiting to be sent again. */
    val pending: Int @Synchronized get() = waiting.size

    /**
     * Records one event and sends it with any still waiting. Call off the main thread.
     * Returns false when nothing was accepted. Like the official collector, a batch that fails
     * (offline, server busy, signed out) stays queued, at most [MAX_WAITING], and goes with the
     * next event; a batch the server calls malformed (400, 413) is dropped.
     */
    @Synchronized
    fun track(token: String, name: String, props: Map<String, Any> = emptyMap()): Boolean {
        if (token.isBlank()) return false
        val event = event(name, props) ?: return false
        if (waitingFor != token) {
            waiting.clear() // never send one person's actions under another's token
            waitingFor = token
        }
        event.put("at", Instant.now().toString())
        val (endpoint, app) = config ?: loadConfig() ?: return false
        waiting.addLast(event)
        while (waiting.size > MAX_WAITING) waiting.removeFirst()
        if (recordFor != token) {
            if (post(endpoint, "/consents", token, JSONObject().put("app", app)) != 0) return false
            recordFor = token
        }
        val batch = JSONArray()
        waiting.forEach { batch.put(it) }
        return when (post(endpoint, "/events", token, JSONObject().put("app", app).put("events", batch))) {
            0 -> { waiting.clear(); true }
            400, 413 -> { waiting.clear(); false }
            else -> false
        }
    }

    /** Drops queued events, for example at sign-out or after the person erased their user file. */
    @Synchronized
    fun clear() {
        waiting.clear()
        waitingFor = null
        recordFor = null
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

    /** 0 when accepted, otherwise the HTTP status (or -1 when the request did not complete). */
    private fun post(endpoint: String, path: String, token: String, body: JSONObject): Int {
        val req = Request.Builder()
            .url("$endpoint$path")
            .header("Authorization", "Bearer $token")
            .post(body.toString().toRequestBody(json))
            .build()
        return try {
            http.newCall(req).execute().use { if (it.isSuccessful) 0 else it.code }
        } catch (_: java.io.IOException) {
            -1
        }
    }

    companion object {
        const val MAX_WAITING = 100
        private val TAB = Regex("^[a-z][a-z0-9_-]{0,23}$")
        private val KIND = Regex("^(text|photo|video|file|voice|sticker)$")
        private val VERSION = Regex("""^\d{1,4}(\.\d{1,4}){0,3}(-[a-z0-9.]{1,16})?$""")

        /**
         * `app.open` as HRVST's event catalog (src/harvest-catalog.ts) wants it: `platform` is
         * required there, or the server drops the event. Platform, OS family and app version only.
         */
        fun appOpen(version: String, build: String? = null, installSource: String? = null): Map<String, Any> =
            buildMap {
                put("platform", "android")
                put("os", "android")
                put("app_version", version)
                build?.let { put("build", it) }
                installSource?.let { put("install_source", it) }
            }

        private val BUILD = Regex("^[A-Za-z0-9._-]{1,24}$")
        private val INSTALL = setOf("store", "sideload", "unknown")

        /**
         * The installing package as the catalog's `install_source`: a known app store, a sideload
         * (package installer or adb), or unknown. Same list as HRVST's own Android app.
         */
        fun installSourceOf(installer: String?): String = when (installer) {
            null, "" -> "sideload"
            "com.android.vending", "ru.vk.store", "com.huawei.appmarket", "com.sec.android.app.samsungapps",
            "com.xiaomi.mipicks", "com.amazon.venezia" -> "store"
            "com.android.packageinstaller", "com.google.android.packageinstaller", "com.android.shell" -> "sideload"
            else -> "unknown"
        }

        /** Properties an event must carry, or it is not sent. */
        private val REQUIRED: Map<String, List<String>> = mapOf("app.open" to listOf("platform"), "error.app" to listOf("kind"))

        private val random = SecureRandom()
        private const val EID = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

        /**
         * 15 random characters, as the official collector makes them, so HRVST stores a batch sent
         * twice (a retry after a lost reply) once. Not tied to the person or the device.
         */
        fun eventId(): String {
            val bytes = ByteArray(15).also { random.nextBytes(it) }
            return String(CharArray(bytes.size) { EID[bytes[it].toInt() and 63] })
        }

        /** The events this app records and the property each may carry. */
        val EVENTS: Map<String, Map<String, (Any) -> Boolean>> = mapOf(
            "app.open" to mapOf(
                "platform" to { v: Any -> v == "android" },
                "os" to { v: Any -> v == "android" },
                "app_version" to { v: Any -> v is String && VERSION.matches(v) },
                "build" to { v: Any -> v is String && BUILD.matches(v) },
                "install_source" to { v: Any -> v in INSTALL },
            ),
            "tab.open" to mapOf("tab" to { v: Any -> v is String && TAB.matches(v) }),
            "message.send" to mapOf("kind" to { v: Any -> v is String && KIND.matches(v) }),
            "call.start" to mapOf("video" to { v: Any -> v is Boolean }),
            // A crash or ANR of an earlier run (HrvstExits): its kind only, never a stack or message.
            "error.app" to mapOf(
                "kind" to { v: Any -> v == "crash" || v == "anr" },
                "fatal" to { v: Any -> v is Boolean },
                "app_version" to { v: Any -> v is String && VERSION.matches(v) },
            ),
        )

        /** The event as sent, or null when [name] is not listed. Unlisted or bad values are dropped. */
        fun event(name: String, props: Map<String, Any> = emptyMap()): JSONObject? {
            val spec = EVENTS[name] ?: return null
            val out = JSONObject().put("name", name).put("eid", eventId())
            val kept = JSONObject()
            for ((key, ok) in spec) props[key]?.takeIf(ok)?.let { kept.put(key, it) }
            if (REQUIRED[name].orEmpty().any { !kept.has(it) }) return null
            if (kept.length() > 0) out.put("props", kept)
            return out
        }
    }
}
