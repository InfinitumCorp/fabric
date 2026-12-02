package com.infinitum.fabric;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** The shell's checks on what the page hands it: file names, file types, pop-up hosts, text length. */
public class ShellChecksTest {
    @Test
    public void fileNamesLoseTheirPath() {
        assertEquals("passwd", Saver.safeName("../../etc/passwd"));
        assertEquals("evil.txt", Saver.safeName("C:\\Windows\\evil.txt"));
        assertEquals("backup.fabric", Saver.safeName("backup.fabric"));
    }

    @Test
    public void fileNamesLoseReservedAndControlCharacters() {
        assertEquals("a_b_c_d_.png", Saver.safeName("a<b>c:d?.png"));
        assertEquals("line_break.txt", Saver.safeName("line\nbreak.txt"));
    }

    @Test
    public void hiddenOrEmptyNamesBecomeOrdinary() {
        assertEquals("profile", Saver.safeName(".profile"));
        assertEquals("file", Saver.safeName(".."));
        assertEquals("file", Saver.safeName(""));
        assertEquals("file", Saver.safeName(null));
        assertEquals("file", Saver.safeName("dir/"));
    }

    @Test
    public void longNamesKeepTheirExtension() {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < 300; i++) b.append('x');
        String n = Saver.safeName(b + ".jpeg");
        assertEquals(120, n.length());
        assertTrue(n.endsWith(".jpeg"));
    }

    @Test
    public void mimeTypesAreCheckedNotTrusted() {
        assertEquals("image/png", Saver.safeMime("image/png"));
        assertEquals("text/plain", Saver.safeMime(" Text/Plain; charset=utf-8 "));
        assertEquals("application/vnd.android.package-archive", Saver.safeMime("application/vnd.android.package-archive"));
        assertEquals("application/octet-stream", Saver.safeMime("not a type"));
        assertEquals("application/octet-stream", Saver.safeMime("image/png\r\nX: y"));
        assertEquals("application/octet-stream", Saver.safeMime(null));
    }

    @Test
    public void onlyCumulusIdShowsInTheSignInWindow() {
        assertTrue(AuthPopup.signInHost("https", "id.cumuluscloud.app", true));
        assertTrue(AuthPopup.signInHost("https", "ru.id.cumuluscloud.app", true));
        assertTrue(AuthPopup.signInHost("HTTPS", "ID.CumulusCloud.App", true));
        assertTrue(AuthPopup.signInHost("https", "cumuluscloud.app", true));
        assertFalse(AuthPopup.signInHost("https", "evilcumuluscloud.app", true));
        assertFalse(AuthPopup.signInHost("https", "cumuluscloud.app.evil.com", true));
        assertFalse(AuthPopup.signInHost("http", "id.cumuluscloud.app", true));
        assertFalse(AuthPopup.signInHost("https", "accounts.google.com", true));
        assertFalse(AuthPopup.signInHost("intent", "id.cumuluscloud.app", true));
        assertFalse(AuthPopup.signInHost(null, "id.cumuluscloud.app", true));
        assertFalse(AuthPopup.signInHost("https", null, true));
    }

    @Test
    public void aLocalIdStandInOnlyInDebugBuilds() {
        assertTrue(AuthPopup.signInHost("http", "localhost", false));
        assertTrue(AuthPopup.signInHost("http", "127.0.0.1", false));
        assertFalse(AuthPopup.signInHost("http", "localhost", true));
        assertFalse(AuthPopup.signInHost("http", "10.0.2.2", false));
    }

    @Test
    public void notificationTextIsClipped() {
        assertEquals("short", Notifier.clip("short", 10));
        assertEquals("abcdefghi…", Notifier.clip("abcdefghijklmnop", 10));
        assertEquals(10, Notifier.clip("abcdefghijklmnop", 10).length());
    }
}
