package app.infinitumfabric.client.data

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build

/**
 * Crashes and ANRs of earlier runs, for HRVST's `error.app` event, the way HRVST's own Android app
 * reports them (InfinitumCorp/hrvst HrvstExitPlugin): Android 11+ keeps why a process ended; each
 * crash, native crash or ANR newer than the last one reported goes out once, as its kind only.
 * No stack, message, trace file or device identifier leaves the phone.
 */
object HrvstExits {
    private const val PREFS = "hrvst_exit"
    private const val LAST = "last_reported"

    /** One earlier exit: when it happened and Android's reason code. */
    data class Exit(val at: Long, val reason: Int)

    /** Reason codes, as in [ApplicationExitInfo] (kept here so the choice runs in JVM tests). */
    const val REASON_ANR = 6
    const val REASON_CRASH = 4
    const val REASON_CRASH_NATIVE = 5

    /**
     * The kinds to send and the new "last reported" time. The first launch (last = 0) only notes
     * where to start: exits from before collection are not sent.
     */
    fun pick(exits: List<Exit>, last: Long, now: Long): Pair<List<String>, Long> {
        var newest = last
        val kinds = mutableListOf<String>()
        for (exit in exits.sortedBy { it.at }) {
            if (exit.at <= last) continue
            newest = maxOf(newest, exit.at)
            kindOf(exit.reason)?.let { kinds += it }
        }
        if (last == 0L) return emptyList<String>() to maxOf(newest, now)
        return kinds to newest
    }

    private fun kindOf(reason: Int): String? = when (reason) {
        REASON_CRASH, REASON_CRASH_NATIVE -> "crash"
        REASON_ANR -> "anr"
        else -> null
    }

    /** `error.app` props for each exit not yet reported, at most 10. Empty before Android 11. */
    fun pending(context: Context, appVersion: String): List<Map<String, Any>> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return emptyList()
        val am = context.getSystemService(ActivityManager::class.java) ?: return emptyList()
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val infos: List<ApplicationExitInfo> = runCatching {
            am.getHistoricalProcessExitReasons(context.packageName, 0, 10)
        }.getOrDefault(emptyList())
        val (kinds, newest) = pick(infos.map { Exit(it.timestamp, it.reason) }, prefs.getLong(LAST, 0L), System.currentTimeMillis())
        prefs.edit().putLong(LAST, newest).apply()
        return kinds.map { mapOf("kind" to it, "fatal" to true, "app_version" to appVersion) }
    }
}
