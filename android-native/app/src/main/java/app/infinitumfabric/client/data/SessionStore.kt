package app.infinitumfabric.client.data

import android.content.Context
import android.content.SharedPreferences

/**
 * Keeps the Cumulus ID session (keyed by the verified ID token's sub, stored as "cid") and the
 * in-flight PKCE, state and nonce values. Private to the app; backups are off.
 */
interface SessionStore {
    fun loadSession(): CidSession?
    fun saveSession(session: CidSession?)
    fun loadPending(): CidPending?
    fun savePending(pending: CidPending?)
}

class MemorySessionStore : SessionStore {
    private var session: CidSession? = null
    private var pending: CidPending? = null
    override fun loadSession() = session
    override fun saveSession(session: CidSession?) { this.session = session }
    override fun loadPending() = pending
    override fun savePending(pending: CidPending?) { this.pending = pending }
}

/**
 * Sessions and PKCE values are kept as inf512-v1 envelopes (see [Inf512]): one AES-256-GCM blob per
 * record under an HKDF-SHA-512 subkey of a 512-bit master key. The master is random, lives in the app's
 * private prefs only wrapped by a non-exportable Android Keystore AES-256-GCM key, and is never logged.
 * Values saved in plaintext by older versions are read once, then sealed and the plaintext removed.
 */
class PrefsSessionStore(context: Context) : SessionStore {
    private val prefs: SharedPreferences = context.getSharedPreferences("cumulus-id", Context.MODE_PRIVATE)
    private val sessionInfo = Inf512.info("fabric-android", "cid-session")
    private val pendingInfo = Inf512.info("fabric-android", "cid-pending")

    private fun master(): ByteArray {
        val ks = java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val alias = "fabric-inf512-wrap"
        if (!ks.containsAlias(alias)) {
            javax.crypto.KeyGenerator.getInstance(android.security.keystore.KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(
                    android.security.keystore.KeyGenParameterSpec.Builder(alias, android.security.keystore.KeyProperties.PURPOSE_ENCRYPT or android.security.keystore.KeyProperties.PURPOSE_DECRYPT)
                        .setBlockModes(android.security.keystore.KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(android.security.keystore.KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256).build(),
                )
            }.generateKey()
        }
        val wrapKey = ks.getKey(alias, null) as javax.crypto.SecretKey
        val stored = prefs.getString("inf5_master", null)
        if (stored != null) {
            val raw = android.util.Base64.decode(stored, android.util.Base64.NO_WRAP)
            val c = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
            c.init(javax.crypto.Cipher.DECRYPT_MODE, wrapKey, javax.crypto.spec.GCMParameterSpec(128, raw.copyOfRange(0, 12)))
            return c.doFinal(raw, 12, raw.size - 12)
        }
        val fresh = Inf512.newMaster()
        val c = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
        c.init(javax.crypto.Cipher.ENCRYPT_MODE, wrapKey)
        prefs.edit().putString("inf5_master", android.util.Base64.encodeToString(c.iv + c.doFinal(fresh), android.util.Base64.NO_WRAP)).apply()
        return fresh
    }

    private fun putSealed(key: String, info: String, json: org.json.JSONObject) {
        val sealed = Inf512.seal(master(), info, json.toString().toByteArray())
        prefs.edit().putString(key, android.util.Base64.encodeToString(sealed, android.util.Base64.NO_WRAP)).apply()
    }

    /** Null when absent, or when it cannot be opened (altered, or the Keystore key is gone): the person signs in again. */
    private fun getSealed(key: String, info: String): org.json.JSONObject? {
        val text = prefs.getString(key, null) ?: return null
        return try {
            org.json.JSONObject(String(Inf512.open(master(), info, android.util.Base64.decode(text, android.util.Base64.NO_WRAP))))
        } catch (_: Exception) {
            prefs.edit().remove(key).apply()
            null
        }
    }

    override fun loadSession(): CidSession? {
        getSealed("inf5_session", sessionInfo)?.let { j ->
            return CidSession(
                token = j.getString("token"),
                expiresAtMillis = j.getLong("until"),
                profile = CidProfile(j.getString("cid"), j.getString("username"), j.getString("email"), j.getString("handle")),
            ).takeIf { j.optString("iss") == CidConfig.OIDC_ISSUER && it.profile.cid.isNotEmpty() }
        }
        // migration: a plaintext session from an older version is sealed once and the plaintext removed
        val token = prefs.getString("token", null) ?: return null
        if (prefs.getString("iss", null) != CidConfig.OIDC_ISSUER || prefs.getString("cid", "").isNullOrEmpty()) {
            saveSession(null)
            return null
        }
        val session = CidSession(
            token = token,
            expiresAtMillis = prefs.getLong("until", 0L),
            profile = CidProfile(
                cid = prefs.getString("cid", "").orEmpty(),
                username = prefs.getString("username", "").orEmpty(),
                email = prefs.getString("email", "").orEmpty(),
                handle = prefs.getString("handle", "").orEmpty(),
            ),
        )
        saveSession(session)
        return session
    }

    override fun saveSession(session: CidSession?) {
        val legacy = listOf("token", "until", "iss", "cid", "username", "email", "handle")
        if (session == null) {
            prefs.edit().apply { legacy.forEach(::remove); remove("inf5_session") }.apply()
            return
        }
        putSealed(
            "inf5_session", sessionInfo,
            org.json.JSONObject().put("token", session.token).put("until", session.expiresAtMillis).put("iss", CidConfig.OIDC_ISSUER)
                .put("cid", session.profile.cid).put("username", session.profile.username)
                .put("email", session.profile.email).put("handle", session.profile.handle),
        )
        prefs.edit().apply { legacy.forEach(::remove) }.apply()
    }

    override fun loadPending(): CidPending? {
        getSealed("inf5_pending", pendingInfo)?.let { j ->
            return CidPending(j.getString("verifier"), j.getString("state"), j.getString("issuer"), j.getString("nonce"))
        }
        val verifier = prefs.getString("p_verifier", null) ?: return null
        val state = prefs.getString("p_state", null) ?: return null
        val issuer = prefs.getString("p_issuer", null) ?: return null
        val nonce = prefs.getString("p_nonce", null) ?: return null
        return CidPending(verifier, state, issuer, nonce).also { savePending(it) }
    }

    override fun savePending(pending: CidPending?) {
        val legacy = listOf("p_verifier", "p_state", "p_issuer", "p_nonce")
        if (pending == null) {
            prefs.edit().apply { legacy.forEach(::remove); remove("inf5_pending") }.apply()
            return
        }
        putSealed(
            "inf5_pending", pendingInfo,
            org.json.JSONObject().put("verifier", pending.verifier).put("state", pending.state).put("issuer", pending.issuer).put("nonce", pending.nonce),
        )
        prefs.edit().apply { legacy.forEach(::remove) }.apply()
    }
}
