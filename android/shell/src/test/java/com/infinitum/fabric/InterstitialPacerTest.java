package com.infinitum.fabric;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class InterstitialPacerTest {
    private long now = 1_000_000L;

    @Test
    public void waitsAtSessionStartThenSpacesAndCaps() {
        InterstitialPacer p = new InterstitialPacer(() -> now, 120_000, 600_000, 2);
        assertFalse(p.allowed());
        now += 120_000;
        assertTrue(p.allowed());
        p.recordShown();
        now += 599_999;
        assertFalse(p.allowed());
        now += 1;
        assertTrue(p.allowed());
        p.recordShown();
        now += 6_000_000;
        assertFalse(p.allowed());
    }
}
