package com.infinitum.fabric;

import java.util.function.LongSupplier;

/**
 * When a full-screen ad may show: never in the first minutes of a session, never close to
 * the last one, and only a few times per process. Pure logic, unit tested.
 */
public final class InterstitialPacer {
    private final LongSupplier clock;
    private final long firstAfterMs;
    private final long minGapMs;
    private final int perSession;
    private final long startedAt;
    private long lastShownAt = -1;
    private int shown = 0;

    public InterstitialPacer(LongSupplier clock, long firstAfterMs, long minGapMs, int perSession) {
        this.clock = clock;
        this.firstAfterMs = firstAfterMs;
        this.minGapMs = minGapMs;
        this.perSession = perSession;
        this.startedAt = clock.getAsLong();
    }

    public InterstitialPacer() {
        this(System::currentTimeMillis, 2 * 60_000L, 10 * 60_000L, 6);
    }

    public boolean allowed() {
        long now = clock.getAsLong();
        if (shown >= perSession) return false;
        if (now - startedAt < firstAfterMs) return false;
        return lastShownAt < 0 || now - lastShownAt >= minGapMs;
    }

    public void recordShown() {
        lastShownAt = clock.getAsLong();
        shown++;
    }
}
