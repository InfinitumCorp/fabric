package app.infinitumfabric.client.data

import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * inf512-v1 for the Android client: a 512-bit master key, HKDF-SHA-512 subkeys, AES-256-GCM
 * records. There is no "AES-512". Same envelope as the relay and web client
 * (shared/inf512.js): "INF5" | 1 | 1 (GCM) | 1 (HKDF-SHA-512) | salt(32) | nonce(12) | ciphertext+tag.
 * Only javax.crypto primitives are used; HKDF (RFC 5869) is composed from HMAC-SHA-512.
 */
object Inf512 {
    private val MAGIC = byteArrayOf('I'.code.toByte(), 'N'.code.toByte(), 'F'.code.toByte(), '5'.code.toByte())
    private const val HEAD = 7
    private const val SALT = 32
    private const val NONCE = 12
    private val random = SecureRandom()

    fun newMaster(): ByteArray = ByteArray(64).also(random::nextBytes)

    fun info(product: String, purpose: String, id: String = "") = "inf512-v1|$product|$purpose|$id"

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA512").apply { init(SecretKeySpec(key, "HmacSHA512")) }.doFinal(data)

    /** HKDF-SHA-512 (RFC 5869). */
    fun hkdf512(master: ByteArray, salt: ByteArray, info: String, length: Int = 32): ByteArray {
        require(master.size == 64) { "inf512: master key must be 64 bytes" }
        val prk = hmac(salt, master)
        var t = ByteArray(0)
        val out = java.io.ByteArrayOutputStream()
        var i = 1
        while (out.size() < length) {
            t = hmac(prk, t + info.toByteArray() + byteArrayOf(i++.toByte()))
            out.write(t)
        }
        return out.toByteArray().copyOf(length)
    }

    private fun head() = MAGIC + byteArrayOf(1, 1, 1)

    fun isEnvelope(b: ByteArray) = b.size >= HEAD + SALT + NONCE + 16 && MAGIC.indices.all { b[it] == MAGIC[it] }

    fun seal(master: ByteArray, info: String, plain: ByteArray): ByteArray {
        val salt = ByteArray(SALT).also(random::nextBytes)
        val nonce = ByteArray(NONCE).also(random::nextBytes) // fresh random 96-bit nonce per record
        val h = head()
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(hkdf512(master, salt, info), "AES"), GCMParameterSpec(128, nonce))
        c.updateAAD(h + info.toByteArray())
        return h + salt + nonce + c.doFinal(plain)
    }

    /** Throws [java.security.GeneralSecurityException] when the data was altered or the key or info is wrong. */
    fun open(master: ByteArray, info: String, sealed: ByteArray): ByteArray {
        require(isEnvelope(sealed)) { "inf512: not an INF5 envelope" }
        require(sealed[4].toInt() == 1 && sealed[5].toInt() == 1 && sealed[6].toInt() == 1) { "inf512: unsupported envelope" }
        val salt = sealed.copyOfRange(HEAD, HEAD + SALT)
        val nonce = sealed.copyOfRange(HEAD + SALT, HEAD + SALT + NONCE)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(hkdf512(master, salt, info), "AES"), GCMParameterSpec(128, nonce))
        c.updateAAD(sealed.copyOfRange(0, HEAD) + info.toByteArray())
        return c.doFinal(sealed, HEAD + SALT + NONCE, sealed.size - HEAD - SALT - NONCE)
    }
}
