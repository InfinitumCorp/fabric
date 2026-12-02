package app.infinitumfabric.client

import app.infinitumfabric.client.data.HrvstExits
import app.infinitumfabric.client.data.HrvstExits.Exit
import app.infinitumfabric.client.data.HrvstUsage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HrvstExitsTest {
    @Test
    fun firstLaunchOnlyNotesWhereToStart() {
        val (kinds, last) = HrvstExits.pick(listOf(Exit(500, HrvstExits.REASON_CRASH)), 0L, 1_000)
        assertTrue("exits from before collection are not sent", kinds.isEmpty())
        assertEquals(1_000, last)
    }

    @Test
    fun newerCrashesAndAnrsGoOutOnceByKind() {
        val exits = listOf(
            Exit(900, HrvstExits.REASON_CRASH), // already reported
            Exit(1_100, HrvstExits.REASON_CRASH_NATIVE),
            Exit(1_200, 1), // a normal exit: not sent, but moves the mark
            Exit(1_300, HrvstExits.REASON_ANR),
        )
        val (kinds, last) = HrvstExits.pick(exits, 1_000, 5_000)
        assertEquals(listOf("crash", "anr"), kinds)
        assertEquals(1_300, last)
        val (again, _) = HrvstExits.pick(exits, last, 6_000)
        assertTrue(again.isEmpty())
    }

    @Test
    fun errorEventCarriesKindOnly() {
        val ev = HrvstUsage.event("error.app", mapOf("kind" to "crash", "fatal" to true, "app_version" to "0.1.0", "stack" to "at x.y"))!!
        val props = ev.getJSONObject("props")
        assertEquals("crash", props.getString("kind"))
        assertFalse(props.has("stack"))
        assertNull("kind is required", HrvstUsage.event("error.app", mapOf("fatal" to true)))
        assertNull(HrvstUsage.event("error.app", mapOf("kind" to "oops")))
    }

    @Test
    fun everyEventHasAnIdForDuplicateCheck() {
        val a = HrvstUsage.event("tab.open", mapOf("tab" to "chats"))!!.getString("eid")
        val b = HrvstUsage.event("tab.open", mapOf("tab" to "chats"))!!.getString("eid")
        assertTrue(Regex("^[A-Za-z0-9_-]{8,40}$").matches(a))
        assertTrue(a != b)
    }

    @Test
    fun appOpenCarriesBuildAndInstallSourceOnly() {
        assertEquals("store", HrvstUsage.installSourceOf("com.android.vending"))
        assertEquals("store", HrvstUsage.installSourceOf("ru.vk.store"))
        assertEquals("sideload", HrvstUsage.installSourceOf(null))
        assertEquals("sideload", HrvstUsage.installSourceOf("com.android.shell"))
        assertEquals("unknown", HrvstUsage.installSourceOf("org.example.market"))
        val props = HrvstUsage.event("app.open", HrvstUsage.appOpen("0.1.0", "7", "store"))!!.getJSONObject("props")
        assertEquals("7", props.getString("build"))
        assertEquals("store", props.getString("install_source"))
        val bad = HrvstUsage.event("app.open", HrvstUsage.appOpen("0.1.0", "7 beta/x", "org.example.market"))!!.getJSONObject("props")
        assertFalse(bad.has("build"))
        assertFalse("only the catalog's values", bad.has("install_source"))
    }
}
