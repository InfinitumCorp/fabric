package com.infinitum.fabric;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

/**
 * Message notifications for the page. Android's WebView has no Notification API, so the page's
 * notifications come here instead (public/android-shell.js puts a stand-in for it on the page).
 * The page decides what a notification says, and it already hides who and what for locked chats.
 * Tapping one brings the app to the front and tells the page which chat to open.
 */
final class Notifier {
    static final String CHANNEL = "messages";
    static final String EXTRA_TAG = "fabric.notification.tag";
    private static final int MAX_TEXT = 240;

    private final Activity activity;

    Notifier(Activity activity) {
        this.activity = activity;
        NotificationManager nm = activity.getSystemService(NotificationManager.class);
        if (nm != null && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Messages", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("New messages and calls");
            ch.setShowBadge(true);
            nm.createNotificationChannel(ch);
        }
    }

    /** "granted", "denied" (asked and refused, or switched off) or "default" (not asked yet). */
    String permission(boolean askedBefore) {
        NotificationManager nm = activity.getSystemService(NotificationManager.class);
        boolean enabled = nm == null || nm.areNotificationsEnabled();
        if (Build.VERSION.SDK_INT >= 33) {
            if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
                return enabled ? "granted" : "denied";
            }
            return askedBefore ? "denied" : "default";
        }
        return enabled ? "granted" : "denied";
    }

    static boolean needsRuntimePermission() {
        return Build.VERSION.SDK_INT >= 33;
    }

    /** Shows (or replaces, by tag) one notification. */
    void show(String tag, String title, String body, boolean silent) {
        if (!"granted".equals(permission(true))) return;
        NotificationManager nm = activity.getSystemService(NotificationManager.class);
        if (nm == null) return;
        String key = clip(tag == null ? "" : tag, 200);
        Intent open = new Intent(activity, MainActivity.class)
            .setAction(Intent.ACTION_VIEW)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_TAG, key);
        PendingIntent pi = PendingIntent.getActivity(activity, key.hashCode(), open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = new Notification.Builder(activity, CHANNEL);
        b.setSmallIcon(R.drawable.notify)
            .setContentTitle(clip(title == null || title.isEmpty() ? "FabriC++" : title, 80))
            .setContentText(clip(body == null ? "" : body, MAX_TEXT))
            .setStyle(new Notification.BigTextStyle().bigText(clip(body == null ? "" : body, MAX_TEXT)))
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setOnlyAlertOnce(silent)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(new Notification.Builder(activity, CHANNEL)
                .setSmallIcon(R.drawable.notify)
                .setContentTitle("FabriC++")
                .setContentText("New message")
                .build())
            .setContentIntent(pi);
        nm.notify(key, 1, b.build());
    }

    void cancel(String tag) {
        NotificationManager nm = activity.getSystemService(NotificationManager.class);
        if (nm != null && tag != null) nm.cancel(clip(tag, 200), 1);
    }

    static String clip(String s, int n) {
        return s.length() <= n ? s : s.substring(0, n - 1) + "…";
    }

    static boolean isNotificationTap(Intent i) {
        return i != null && i.hasExtra(EXTRA_TAG);
    }
}
