# bare-kit-kotlin's JNI bridge looks up Native, BareKitException$Failed and the
# Worklet.onExit()/Ipc.onPoll() callbacks by name.
-keep class to.holepunch.bare.kit.** { *; }
-keep class to.holepunch.bare.stow.host.** { *; }

# libpeartube.so binds its functions to these names.
-keepclasseswithmembernames class com.peartube.app.player.NativePlayer {
    native <methods>;
}
-keep interface com.peartube.app.player.ByteSourceCallback { *; }
-keep class * implements com.peartube.app.player.ByteSourceCallback {
    public int readAt(long, java.nio.ByteBuffer, int);
    public void cancel();
    public void release();
}

# libpeartube_jni.so binds its functions to these names.
-keepclasseswithmembernames class com.peartube.shared.PearTubeNative {
    native <methods>;
}
