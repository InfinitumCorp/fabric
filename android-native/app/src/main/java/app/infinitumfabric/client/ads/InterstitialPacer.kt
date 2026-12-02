package app.infinitumfabric.client.ads

/**
 * When a full-screen ad may show. Never in the first [firstAfterMs] of a session, never
 * closer than [minGapMs] to the last one, and at most [perSession] times per process.
 * Pure logic, so it is unit tested without the ads SDK.
 */
class InterstitialPacer(
    private val clock: () -> Long = System::currentTimeMillis,
    private val firstAfterMs: Long = 2 * 60_000L,
    private val minGapMs: Long = 10 * 60_000L,
    private val perSession: Int = 6,
) {
    private val startedAt = clock()
    private var lastShownAt: Long? = null
    private var shown = 0

    fun allowed(): Boolean {
        val now = clock()
        if (shown >= perSession) return false
        if (now - startedAt < firstAfterMs) return false
        val last = lastShownAt ?: return true
        return now - last >= minGapMs
    }

    fun recordShown() {
        lastShownAt = clock()
        shown++
    }
}
