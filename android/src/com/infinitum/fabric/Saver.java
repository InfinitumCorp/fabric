package com.infinitum.fabric;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Base64;
import android.widget.Toast;

import java.io.OutputStream;
import java.util.Locale;

/**
 * Saving files from the page: the backup file, files and photos from chats, exported settings.
 * In a browser those are blob: links with a download name; a WebView drops them silently, so
 * public/android-shell.js reads the blob and hands it here. Android 10 and later put it in
 * Downloads with no permission; Android 8 and 9 ask where to save it with the system picker.
 */
final class Saver {
    static final int CREATE_DOCUMENT = 4;
    /** Larger files than this are refused rather than held in memory twice. */
    static final int MAX_BYTES = 64 * 1024 * 1024;

    private final Activity activity;
    private byte[] pendingBytes;

    Saver(Activity activity) {
        this.activity = activity;
    }

    /** A safe file name: no path, no control or reserved characters, not empty, at most 120 chars. */
    static String safeName(String name) {
        String n = name == null ? "" : name;
        int slash = Math.max(n.lastIndexOf('/'), n.lastIndexOf('\\'));
        if (slash >= 0) n = n.substring(slash + 1);
        n = n.replaceAll("[\\p{Cntrl}<>:\"|?*]", "_").trim();
        while (n.startsWith(".")) n = n.substring(1);
        if (n.isEmpty()) n = "file";
        if (n.length() > 120) {
            int dot = n.lastIndexOf('.');
            String ext = dot > 0 && n.length() - dot <= 10 ? n.substring(dot) : "";
            n = n.substring(0, 120 - ext.length()) + ext;
        }
        return n;
    }

    static String safeMime(String mime) {
        if (mime == null) return "application/octet-stream";
        String m = mime.trim().toLowerCase(Locale.ROOT);
        int semi = m.indexOf(';');
        if (semi >= 0) m = m.substring(0, semi).trim();
        return m.matches("[a-z0-9.+-]+/[a-z0-9.+-]+") ? m : "application/octet-stream";
    }

    /** Called from the page (any thread). Returns false when the data is not usable. */
    boolean save(String name, String mime, String base64) {
        if (base64 == null) return false;
        byte[] bytes;
        try {
            bytes = Base64.decode(base64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            return false;
        }
        if (bytes.length > MAX_BYTES) return false;
        String file = safeName(name);
        String type = safeMime(mime);
        activity.runOnUiThread(() -> {
            if (Build.VERSION.SDK_INT >= 29) toDownloads(file, type, bytes);
            else pick(file, type, bytes);
        });
        return true;
    }

    @androidx.annotation.RequiresApi(29)
    private void toDownloads(String file, String type, byte[] bytes) {
        ContentResolver cr = activity.getContentResolver();
        ContentValues v = new ContentValues();
        v.put(MediaStore.MediaColumns.DISPLAY_NAME, file);
        v.put(MediaStore.MediaColumns.MIME_TYPE, type);
        v.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri item = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
        if (item == null) { toast("Could not save " + file + "."); return; }
        try (OutputStream out = cr.openOutputStream(item)) {
            if (out == null) throw new java.io.IOException("no stream");
            out.write(bytes);
        } catch (Exception e) {
            cr.delete(item, null, null);
            toast("Could not save " + file + ".");
            return;
        }
        v.clear();
        v.put(MediaStore.MediaColumns.IS_PENDING, 0);
        cr.update(item, v, null, null);
        toast("Saved " + file + " to Downloads.");
    }

    private void pick(String file, String type, byte[] bytes) {
        pendingBytes = bytes;
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(type)
            .putExtra(Intent.EXTRA_TITLE, file);
        try {
            activity.startActivityForResult(i, CREATE_DOCUMENT);
        } catch (Exception e) {
            pendingBytes = null;
            toast("No app here can save files.");
        }
    }

    /** onActivityResult for CREATE_DOCUMENT. */
    void picked(int result, Intent data) {
        byte[] bytes = pendingBytes;
        pendingBytes = null;
        if (bytes == null || result != Activity.RESULT_OK || data == null || data.getData() == null) return;
        try (OutputStream out = activity.getContentResolver().openOutputStream(data.getData())) {
            if (out == null) throw new java.io.IOException("no stream");
            out.write(bytes);
            toast("Saved.");
        } catch (Exception e) {
            toast("Could not save the file.");
        }
    }

    private void toast(String text) {
        Toast.makeText(activity, text, Toast.LENGTH_SHORT).show();
    }
}
