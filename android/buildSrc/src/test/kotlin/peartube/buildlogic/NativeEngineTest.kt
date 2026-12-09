package peartube.buildlogic

import org.gradle.api.GradleException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class NativeEngineTest {
    private val legacyLock = mapOf(
        "release" to "ffi-56147dafd",
        "assets" to mapOf(
            "android-arm64" to mapOf("file" to "peartube_native_ffi-android-arm64.so"),
            "android-arm64-dev" to mapOf("file" to "peartube_native_ffi-android-arm64-dev.so"),
            "header" to mapOf("file" to "peartube_native.h"),
        ),
    )

    private val armv7Lock = mapOf(
        "release" to "ffi-deadbeef0",
        "assets" to mapOf(
            "android-arm64" to mapOf("file" to "peartube_native_ffi-android-arm64.so"),
            "android-arm64-dev" to mapOf("file" to "peartube_native_ffi-android-arm64-dev.so"),
            "android-armv7" to mapOf("file" to "peartube_native_ffi-android-armv7.so"),
            "header" to mapOf("file" to "peartube_native.h"),
        ),
    )

    @Test
    fun mapsArm64AndArmv7AssetKeys() {
        assertEquals("android-arm64", nativeAssetKey("arm64-v8a", "release"))
        assertEquals("android-arm64-dev", nativeAssetKey("arm64-v8a", "debug"))
        assertEquals("android-armv7", nativeAssetKey("armeabi-v7a", "release"))
        assertEquals("android-armv7", nativeAssetKey("armeabi-v7a", "debug"))
    }

    @Test
    fun rejectsUnsupportedAbi() {
        try {
            nativeAssetKey("x86_64", "release")
            fail("Expected GradleException for unsupported ABI")
        } catch (error: GradleException) {
            assertTrue(error.message.orEmpty().contains("x86_64"))
        }
    }

    @Test
    fun resolvesPinnedArmv7WhenPresentInLock() {
        val spec = resolveNativeAssetSpec(
            lock = armv7Lock,
            abi = "armeabi-v7a",
            buildType = "release",
            local = null,
            prebuilt = null,
        )
        assertEquals("armeabi-v7a", spec.abi)
        assertEquals("android-armv7", spec.assetKey)
        assertEquals("peartube_native_ffi-android-armv7.so", spec.libraryFile)
        assertEquals("peartube_native.h", spec.headerFile)
        assertEquals("ffi-deadbeef0", spec.release)
    }

    @Test
    fun resolvesPinnedArm64DebugAndRelease() {
        val releaseSpec = resolveNativeAssetSpec(legacyLock, "arm64-v8a", "release", null, null)
        assertEquals("android-arm64", releaseSpec.assetKey)
        assertEquals("peartube_native_ffi-android-arm64.so", releaseSpec.libraryFile)

        val debugSpec = resolveNativeAssetSpec(legacyLock, "arm64-v8a", "debug", null, null)
        assertEquals("android-arm64-dev", debugSpec.assetKey)
        assertEquals("peartube_native_ffi-android-arm64-dev.so", debugSpec.libraryFile)
    }

    @Test
    fun reportsMissingPinnedArmv7ClearlyWhenLockPredatesArmv7() {
        val spec = resolveNativeAssetSpec(
            lock = legacyLock,
            abi = "armeabi-v7a",
            buildType = "release",
            local = null,
            prebuilt = null,
        )
        assertEquals("android-armv7", spec.assetKey)
        assertNull(spec.libraryFile)
        val message = missingPinnedAssetMessage(spec)
        assertTrue(message.contains("ffi-56147dafd"))
        assertTrue(message.contains("android-armv7"))
        assertTrue(message.contains("armeabi-v7a"))
        assertTrue(message.contains("--native-prebuilt"))
    }

    @Test
    fun preservesPrebuiltAndLocalOverridesWithoutLockedArmv7() {
        val prebuiltSpec = resolveNativeAssetSpec(
            lock = legacyLock,
            abi = "armeabi-v7a",
            buildType = "release",
            local = null,
            prebuilt = "/tmp/libpeartube_native_ffi.so",
        )
        assertEquals("android-armv7", prebuiltSpec.assetKey)
        assertEquals("", prebuiltSpec.libraryFile)

        val localSpec = resolveNativeAssetSpec(
            lock = legacyLock,
            abi = "armeabi-v7a",
            buildType = "release",
            local = "/tmp/peartube-native",
            prebuilt = null,
        )
        assertEquals("android-armv7", localSpec.assetKey)
        assertEquals("peartube_native_ffi-android-armv7.so", localSpec.libraryFile)
    }

    @Test
    fun selectsMatchingNdkToolchainForEachAbi() {
        val armv7 = nativeToolchainForAbi("armeabi-v7a")
        assertEquals("armv7a-linux-androideabi29-clang", armv7.clangName)
        assertEquals("arm-linux-androideabi", armv7.sysrootArch)

        val arm64 = nativeToolchainForAbi("arm64-v8a")
        assertEquals("aarch64-linux-android29-clang", arm64.clangName)
        assertEquals("aarch64-linux-android", arm64.sysrootArch)
    }
}
