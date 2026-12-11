package app.infinitumfabric.client

import app.infinitumfabric.client.domain.redact
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RedactTest {
    @Test
    fun hyphenatedJsonKeysAreRedacted() {
        val out = redact("{\"x-api-key\":\"AK_LEAK1\",\"client-secret\": \"CS_LEAK2\",\"refresh-token\":\"RT_LEAK3\",\"room\":\"ok\"}")
        for (leak in listOf("AK_LEAK1", "CS_LEAK2", "RT_LEAK3")) assertFalse(out, out.contains(leak))
        assertTrue(out, out.contains("\"room\":\"ok\""))
    }

    @Test
    fun headerLinesAreRedacted() {
        for (line in listOf("X-Api-Key: AK_LEAK4", "Cookie: sid=SID_LEAK5; theme=dark", "Set-Cookie: sid=SID_LEAK6; Path=/; HttpOnly", "Authorization: Digest username=u, response=DG_LEAK7")) {
            val out = redact(line)
            assertFalse(out, out.contains("LEAK"))
            assertTrue(out, out.endsWith(": [redacted]"))
        }
        assertEquals("cookie consent banner shown", redact("cookie consent banner shown"))
    }
}
