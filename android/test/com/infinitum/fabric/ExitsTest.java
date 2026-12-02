package com.infinitum.fabric;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.List;

import org.junit.Test;

/** Which earlier crashes and ANRs the shell hands to the page's HRVST collector. */
public class ExitsTest {
    @Test
    public void firstLaunchOnlyNotesWhereToStart() {
        Exits.Pick p = Exits.pick(Arrays.asList(new long[] { 500, Exits.REASON_CRASH }), 0L, 1_000);
        assertTrue(p.kinds.isEmpty());
        assertEquals(1_000, p.last);
    }

    @Test
    public void newerCrashesAndAnrsGoOnceByKind() {
        List<long[]> exits = Arrays.asList(
            new long[] { 1_300, Exits.REASON_ANR },
            new long[] { 900, Exits.REASON_CRASH },
            new long[] { 1_100, Exits.REASON_CRASH_NATIVE },
            new long[] { 1_200, 1 });
        Exits.Pick p = Exits.pick(exits, 1_000, 5_000);
        assertEquals(Arrays.asList("crash", "anr"), p.kinds);
        assertEquals(1_300, p.last);
        assertTrue(Exits.pick(exits, p.last, 6_000).kinds.isEmpty());
    }

    @Test
    public void installSourceIsStoreSideloadOrUnknown() {
        assertEquals("store", Exits.installSourceOf("com.android.vending"));
        assertEquals("store", Exits.installSourceOf("ru.vk.store"));
        assertEquals("sideload", Exits.installSourceOf(null));
        assertEquals("sideload", Exits.installSourceOf("com.google.android.packageinstaller"));
        assertEquals("unknown", Exits.installSourceOf("org.example.market"));
    }
}
