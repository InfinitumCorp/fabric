package app.infinitumfabric.client

import app.infinitumfabric.client.data.Inf512
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class Inf512Test {
    private val info = Inf512.info("fabric-android", "session", "cid")

    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

    @Test fun hkdfSha512KnownAnswer() {
        // computed with OpenSSL's HKDF (Node hkdfSync): ikm 64 x 0x0b, salt 00..0c, info "f0f1f2", 42 bytes
        val out = Inf512.hkdf512(ByteArray(64) { 0x0b }, ByteArray(13) { it.toByte() }, "f0f1f2", 42)
        assertEquals("1be18f9d9afbad414bfeceaeb0424a27d6e69d65202f9bd4227d36f7d695cf7007a89d83a5f886d412c5", hex(out))
    }

    @Test fun roundTripAndTamperAndWrongKey() {
        val m = Inf512.newMaster()
        val s = Inf512.seal(m, info, "token".toByteArray())
        assertTrue(Inf512.isEnvelope(s))
        assertEquals("token", String(Inf512.open(m, info, s)))
        for (i in listOf(5, 7, 40, s.size - 1)) {
            val bad = s.copyOf().also { it[i] = (it[i].toInt() xor 1).toByte() }
            try { Inf512.open(m, info, bad); fail("tamper at $i accepted") } catch (_: Exception) {}
        }
        try { Inf512.open(Inf512.newMaster(), info, s); fail("wrong key accepted") } catch (_: Exception) {}
        try { Inf512.open(m, Inf512.info("fabric-android", "other"), s); fail("wrong info accepted") } catch (_: Exception) {}
    }

    @Test fun freshSaltAndNonceEachTime() {
        val m = Inf512.newMaster()
        val a = Inf512.seal(m, info, ByteArray(8))
        val b = Inf512.seal(m, info, ByteArray(8))
        assertFalse(a.copyOfRange(7, 51).contentEquals(b.copyOfRange(7, 51)))
    }

    @Test fun masterMustBe64Bytes() {
        try { Inf512.seal(ByteArray(32), info, ByteArray(1)); fail() } catch (_: IllegalArgumentException) {}
    }
}
