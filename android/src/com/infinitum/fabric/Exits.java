package com.infinitum.fabric;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * Crashes and ANRs of earlier runs, for HRVST's {@code error.app} event, the way HRVST's own Android
 * app reports them (InfinitumCorp/hrvst HrvstExitPlugin). Android 11+ keeps why a process ended; each
 * crash, native crash or ANR newer than the last one reported is handed to the page once, as its kind
 * only. No stack, message, trace file or device identifier leaves the phone.
 */
final class Exits {
    static final int REASON_CRASH = 4;
    static final int REASON_CRASH_NATIVE = 5;
    static final int REASON_ANR = 6;
    private static final String LAST = "hrvstExitLast";

    private Exits() { }

    /** What to report from the exits Android keeps, and the new mark. */
    static final class Pick {
        final List<String> kinds;
        final long last;
        Pick(List<String> kinds, long last) { this.kinds = kinds; this.last = last; }
    }

    /** {@code exits} are {timestamp, reason} pairs. The first launch (last 0) only notes where to start. */
    static Pick pick(List<long[]> exits, long last, long now) {
        List<long[]> sorted = new ArrayList<>(exits);
        sorted.sort(Comparator.comparingLong(e -> e[0]));
        long newest = last;
        List<String> kinds = new ArrayList<>();
        for (long[] e : sorted) {
            if (e[0] <= last) continue;
            newest = Math.max(newest, e[0]);
            String kind = kindOf((int) e[1]);
            if (kind != null) kinds.add(kind);
        }
        if (last == 0L) return new Pick(new ArrayList<>(), Math.max(newest, now));
        return new Pick(kinds, newest);
    }

    private static String kindOf(int reason) {
        if (reason == REASON_CRASH || reason == REASON_CRASH_NATIVE) return "crash";
        if (reason == REASON_ANR) return "anr";
        return null;
    }

    /** Kinds not yet reported, comma separated ("crash,anr"), and marks them reported. "" before Android 11. */
    static String pending(Context ctx, SharedPreferences prefs) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return "";
        ActivityManager am = ctx.getSystemService(ActivityManager.class);
        if (am == null) return "";
        List<long[]> exits = new ArrayList<>();
        try {
            for (ApplicationExitInfo info : am.getHistoricalProcessExitReasons(ctx.getPackageName(), 0, 10)) {
                exits.add(new long[] { info.getTimestamp(), info.getReason() });
            }
        } catch (RuntimeException ignored) {
            return "";
        }
        Pick p = pick(exits, prefs.getLong(LAST, 0L), System.currentTimeMillis());
        prefs.edit().putLong(LAST, p.last).apply();
        return String.join(",", p.kinds);
    }

    /** The installing package as HRVST's install_source; the same list as HRVST's own Android app. */
    static String installSourceOf(String installer) {
        if (installer == null || installer.isEmpty()) return "sideload";
        switch (installer) {
            case "com.android.vending": // Google Play
            case "ru.vk.store": // RuStore
            case "com.huawei.appmarket": // AppGallery
            case "com.sec.android.app.samsungapps": // Galaxy Store
            case "com.xiaomi.mipicks": // GetApps
            case "com.amazon.venezia": // Amazon Appstore
                return "store";
            case "com.android.packageinstaller":
            case "com.google.android.packageinstaller":
            case "com.android.shell": // adb install
                return "sideload";
            default:
                return "unknown";
        }
    }

    /** How this app was installed (store, sideload, unknown). Nothing about the person or the phone. */
    @SuppressWarnings("deprecation")
    static String installSource(Context ctx) {
        String installer = null;
        try {
            installer = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                ? ctx.getPackageManager().getInstallSourceInfo(ctx.getPackageName()).getInstallingPackageName()
                : ctx.getPackageManager().getInstallerPackageName(ctx.getPackageName());
        } catch (Exception ignored) {
            return "unknown";
        }
        return installSourceOf(installer);
    }
}
