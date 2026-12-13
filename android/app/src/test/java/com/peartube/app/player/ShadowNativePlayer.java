package com.peartube.app.player;

import android.view.Surface;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;

/** JNI boundary only: the JVM has no libpeartube. Every Surface binds and retires at once. */
@Implements(value = NativePlayer.class, isInAndroidSdk = false)
public class ShadowNativePlayer {
    static long nextId = 0;

    @Implementation
    protected static void __staticinitialize__() {}

    @Implementation
    protected static long registerSurface(Surface surface, int role) { return ++nextId; }

    @Implementation
    protected static String surfaceRegistrationError(long id) { return null; }

    @Implementation
    protected static int retireSurface(long id, boolean keepReceipt) { return 1; }

    @Implementation
    protected static int surfaceRetirementStatus(long id) { return 1; }

    @Implementation
    protected static void setDisplayVsync(long hwVsyncNs, long periodNs) {}
}
