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
fun shareHrvst(relayBase: String, token: String) {
    if (token.isBlank()) return
    val http = OkHttpClient.Builder().callTimeout(8, TimeUnit.SECONDS).build()
    val base = relayBase.trimEnd('/')
    val cfg = http.newCall(Request.Builder().url("$base/api/hrvst").build()).execute().use { res ->
        if (!res.isSuccessful) return
        JSONObject(res.body?.string().orEmpty())
    }
    if (!cfg.optBoolean("enabled")) return
    val endpoint = cfg.optString("endpoint")
    if (!endpoint.startsWith("https://")) return
    val app = cfg.optString("app", "fabric")
    val json = "application/json".toMediaType()
    fun authed(path: String, body: JSONObject) = Request.Builder()
        .url("$endpoint$path")
        .header("Authorization", "Bearer $token")
        .post(body.toString().toRequestBody(json))
        .build()
    http.newCall(authed("/consents", JSONObject().put("app", app))).execute().close()
    val event = JSONObject().put("name", "app.open").put("at", Instant.now().toString())
    http.newCall(authed("/events", JSONObject().put("app", app).put("events", JSONArray().put(event)))).execute().close()
}
