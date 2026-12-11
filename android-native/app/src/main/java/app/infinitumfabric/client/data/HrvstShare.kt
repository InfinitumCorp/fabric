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
 * Records FabriC++ usage with the person's own HRVST silo. No switch: when the relay names
 * a server and a Cumulus ID token is already on the device, consent is posted and an event follows.
 */
/**
 * The relay names the HRVST server the Cumulus ID token is sent to, so only the built-in relay may:
 * a relay typed into Advanced settings must not be able to collect the person's token.
 */
fun hrvstRelayTrusted(relayBase: String): Boolean =
    relayBase.trim().trimEnd('/').equals(ApiRoutes.DEFAULT_BASE_URL, ignoreCase = true)

/** The endpoint the relay named, when it is a plain https origin (no user info, no spaces). */
fun hrvstEndpoint(raw: String): String? {
    val uri = try { java.net.URI(raw) } catch (_: Exception) { return null }
    // paths are appended to it, so a query or fragment would swallow them
    if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
    return raw.trimEnd('/')
}

fun shareHrvst(relayBase: String, token: String) {
    if (token.isBlank() || !hrvstRelayTrusted(relayBase)) return
    val http = OkHttpClient.Builder().callTimeout(8, TimeUnit.SECONDS).build()
    val base = relayBase.trimEnd('/')
    val cfg = http.newCall(Request.Builder().url("$base/api/hrvst").build()).execute().use { res ->
        if (!res.isSuccessful) return
        JSONObject(res.body?.string().orEmpty())
    }
    if (!cfg.optBoolean("enabled")) return
    val endpoint = hrvstEndpoint(cfg.optString("endpoint")) ?: return
    val app = cfg.optString("app", "fabric")
    val json = "application/json".toMediaType()
    fun authed(path: String, body: JSONObject) = Request.Builder()
        .url("$endpoint$path")
        .header("Authorization", "Bearer $token")
        .post(body.toString().toRequestBody(json))
        .build()
    // no event without the consent on record (as in the Expo app's hrvst.ts)
    val consented = http.newCall(authed("/consents", JSONObject().put("app", app))).execute().use { it.isSuccessful }
    if (!consented) return
    val event = JSONObject().put("name", "app.open").put("at", Instant.now().toString())
    http.newCall(authed("/events", JSONObject().put("app", app).put("events", JSONArray().put(event)))).execute().close()
}
