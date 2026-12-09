package peartube.buildlogic

import org.gradle.api.GradleException
import org.gradle.testfixtures.ProjectBuilder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class NativeEngineTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val legacyLockJson = """
        {
          "release": "ffi-56147dafd",
          "assets": {
            "android-arm64": { "file": "peartube_native_ffi-android-arm64.so", "sha256": "${"a".repeat(64)}" },
            "android-arm64-dev": { "file": "peartube_native_ffi-android-arm64-dev.so", "sha256": "${"b".repeat(64)}" },
            "header": { "file": "peartube_native.h", "sha256": "${"c".repeat(64)}" }
          }
        }
    """.trimIndent()

    private val armv7LockJson = """
        {
          "release": "ffi-deadbeef0",
          "assets": {
            "android-arm64": { "file": "peartube_native_ffi-android-arm64.so", "sha256": "${"a".repeat(64)}" },
            "android-arm64-dev": { "file": "peartube_native_ffi-android-arm64-dev.so", "sha256": "${"b".repeat(64)}" },
            "android-armv7": { "file": "peartube_native_ffi-android-armv7.so", "sha256": "${"d".repeat(64)}" },
            "header": { "file": "peartube_native.h", "sha256": "${"c".repeat(64)}" }
          }
        }
    """.trimIndent()

    private data class TaskFixture(
        val checkout: File,
        val androidDir: File,
        val ndkDir: File,
        val syncLog: File,
        val clangLog: File,
    )

    private fun createFixture(lockJson: String): TaskFixture {
        val checkout = temp.newFolder("checkout-${System.nanoTime()}")
        val androidDir = File(checkout, "android").apply { mkdirs() }
        val jniFile = File(checkout, "android/jni/peartube_jni.c").apply {
            parentFile.mkdirs()
            writeText("/* test jni source */\n")
        }
        check(jniFile.isFile)
        File(checkout, "native.lock").writeText(lockJson)

        val syncLog = File(checkout, "sync-invocations.log")
        val clangLog = File(checkout, "clang-invocations.log")

        // Real python3 spy invoked by NativeEngineTask's ExecOperations.
        File(checkout, "sync-native.py").writeText(
            """
            import json, os, pathlib, sys

            log_path = pathlib.Path(${syncLog.absolutePath.let { "\"$it\"" }})
            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({
                    "argv": sys.argv[1:],
                    "ndk": os.environ.get("ANDROID_NDK_HOME", ""),
                }) + "\n")

            args = sys.argv[1:]
            if args and args[0] == "fetch":
                rest = args[1:]
                local = None
                if "--local" in rest:
                    idx = rest.index("--local")
                    local = rest[idx + 1]
                    del rest[idx:idx + 2]
                keys, out_dir = rest[:-1], pathlib.Path(rest[-1])
                out_dir.mkdir(parents=True, exist_ok=True)
                for key in keys:
                    if key == "header":
                        (out_dir / "peartube_native.h").write_text("#define PT_ABI_VERSION 2u\n")
                    else:
                        prefix = "local" if local else "pinned"
                        (out_dir / f"peartube_native_ffi-{key}.so").write_text(f"{prefix}:{key}")
            """.trimIndent() + "\n",
        )

        val ndkDir = File(checkout, "fake-ndk")
        val hostPrebuilt = File(ndkDir, "toolchains/llvm/prebuilt/test-host")
        val binDir = File(hostPrebuilt, "bin").apply { mkdirs() }
        for (tool in listOf("armv7a-linux-androideabi29-clang", "aarch64-linux-android29-clang")) {
            val wrapper = File(binDir, tool)
            wrapper.writeText(
                """
                #!/bin/sh
                set -eu
                printf '%s|%s\n' "$tool" "$*" >> "${clangLog.absolutePath}"
                out=""
                prev=""
                for arg in "$@"; do
                  if [ "${'$'}prev" = "-o" ]; then out="${'$'}arg"; break; fi
                  prev="${'$'}arg"
                done
                printf 'jni-built-by:%s' "$tool" > "${'$'}out"
                """.trimIndent() + "\n",
            )
            check(wrapper.setExecutable(true))
        }
        File(hostPrebuilt, "sysroot/usr/lib/arm-linux-androideabi/libc++_shared.so").apply {
            parentFile.mkdirs()
            writeText("libcxx-armv7")
        }
        File(hostPrebuilt, "sysroot/usr/lib/aarch64-linux-android/libc++_shared.so").apply {
            parentFile.mkdirs()
            writeText("libcxx-arm64")
        }

        return TaskFixture(checkout, androidDir, ndkDir, syncLog, clangLog)
    }

    private fun readSyncInvocations(logFile: File): List<List<String>> {
        if (!logFile.isFile) return emptyList()
        return logFile.readLines().filter { it.isNotBlank() }.map { line ->
            val parsed = groovy.json.JsonSlurper().parseText(line) as Map<*, *>
            @Suppress("UNCHECKED_CAST")
            parsed["argv"] as List<String>
        }
    }

    private fun registerTask(
        fixture: TaskFixture,
        variant: String = "release",
        buildType: String = "release",
        abi: String = "arm64-v8a",
        local: String? = null,
        prebuilt: String? = null,
    ): NativeEngineTask {
        val project = ProjectBuilder.builder()
            .withProjectDir(fixture.androidDir)
            .withGradleUserHomeDir(File(fixture.checkout, "gradle-user-home"))
            .build()
        val ndkProvider = project.layout.projectDirectory.dir(fixture.ndkDir.absolutePath)
        val taskProvider = project.registerNativeEngine(
            variant = variant,
            buildType = buildType,
            local = local,
            ndk = project.provider { ndkProvider },
            abi = abi,
            prebuilt = prebuilt,
        )
        return taskProvider.get()
    }

    private fun executeTask(
        fixture: TaskFixture,
        variant: String = "release",
        buildType: String = "release",
        abi: String = "arm64-v8a",
        local: String? = null,
        prebuilt: String? = null,
    ): NativeEngineTask = registerTask(fixture, variant, buildType, abi, local, prebuilt).also { it.run() }

    @Test
    fun pinnedArmv7TaskRequestsAndroidArmv7AndPackagesArmv7JniLibs() {
        val fixture = createFixture(armv7LockJson)
        val task = executeTask(fixture, variant = "release", buildType = "release", abi = "armeabi-v7a")

        val invocations = readSyncInvocations(fixture.syncLog)
        assertEquals(2, invocations.size)
        assertEquals(listOf("check", "--strict"), invocations[0])
        assertEquals(listOf("fetch", "android-armv7", "header"), invocations[1].take(3))

        val clangLine = fixture.clangLog.readText().trim()
        assertTrue("expected armv7a clang, got: $clangLine", clangLine.startsWith("armv7a-linux-androideabi29-clang|"))

        val armv7Out = task.libsDir.get().asFile.resolve("armeabi-v7a")
        assertEquals("pinned:android-armv7", armv7Out.resolve("libpeartube_native_ffi.so").readText())
        assertEquals("jni-built-by:armv7a-linux-androideabi29-clang", armv7Out.resolve("libpeartube_jni.so").readText())
        assertEquals("libcxx-armv7", armv7Out.resolve("libc++_shared.so").readText())
        assertFalse(task.libsDir.get().asFile.resolve("arm64-v8a").exists())
    }

    @Test
    fun pinnedArm64TaskRequestsReleaseAndDevAssetsRespectively() {
        val releaseFixture = createFixture(armv7LockJson)
        val releaseTask = executeTask(releaseFixture, variant = "release", buildType = "release", abi = "arm64-v8a")
        val releaseCalls = readSyncInvocations(releaseFixture.syncLog)
        assertEquals(2, releaseCalls.size)
        assertEquals(listOf("check", "--strict"), releaseCalls[0])
        assertEquals(listOf("fetch", "android-arm64", "header"), releaseCalls[1].take(3))
        val releaseOut = releaseTask.libsDir.get().asFile.resolve("arm64-v8a")
        assertEquals("pinned:android-arm64", releaseOut.resolve("libpeartube_native_ffi.so").readText())
        assertEquals("libcxx-arm64", releaseOut.resolve("libc++_shared.so").readText())

        val debugFixture = createFixture(armv7LockJson)
        val debugTask = executeTask(debugFixture, variant = "debug", buildType = "debug", abi = "arm64-v8a")
        val debugCalls = readSyncInvocations(debugFixture.syncLog)
        assertEquals(2, debugCalls.size)
        assertEquals(listOf("check", "--strict"), debugCalls[0])
        assertEquals(listOf("fetch", "android-arm64-dev", "header"), debugCalls[1].take(3))
        val debugOut = debugTask.libsDir.get().asFile.resolve("arm64-v8a")
        assertEquals("pinned:android-arm64-dev", debugOut.resolve("libpeartube_native_ffi.so").readText())
    }

    @Test
    fun pinnedArmv7FailsWithMissingPinDiagnosticBeforeCheckStrictOnOldLock() {
        val fixture = createFixture(legacyLockJson)
        val task = registerTask(fixture, variant = "release", buildType = "release", abi = "armeabi-v7a")
        try {
            task.run()
            fail("Expected GradleException when native.lock lacks android-armv7")
        } catch (error: GradleException) {
            val message = error.message.orEmpty()
            assertTrue("missing release tag in: $message", message.contains("ffi-56147dafd"))
            assertTrue("missing asset key in: $message", message.contains("android-armv7"))
            assertTrue("missing ABI in: $message", message.contains("armeabi-v7a"))
            assertTrue("missing prebuilt hint in: $message", message.contains("--native-prebuilt"))
        }
        assertEquals(
            "sync-native.py must not be invoked before failing on missing pinned asset",
            emptyList<List<String>>(),
            readSyncInvocations(fixture.syncLog),
        )
        assertFalse(fixture.clangLog.exists())
    }

    @Test
    fun prebuiltAndLocalOverridesWorkForArmv7EvenOnOldLock() {
        val prebuiltFixture = createFixture(legacyLockJson)
        val prebuiltLib = File(prebuiltFixture.checkout, "custom-armv7.so").apply {
            writeText("prebuilt-armv7-bytes")
        }
        val prebuiltTask = executeTask(
            prebuiltFixture,
            variant = "release",
            buildType = "release",
            abi = "armeabi-v7a",
            prebuilt = prebuiltLib.absolutePath,
        )
        val prebuiltCalls = readSyncInvocations(prebuiltFixture.syncLog)
        assertEquals(1, prebuiltCalls.size)
        assertEquals(listOf("fetch", "header"), prebuiltCalls[0].take(2))
        val prebuiltOut = prebuiltTask.libsDir.get().asFile.resolve("armeabi-v7a")
        assertEquals("prebuilt-armv7-bytes", prebuiltOut.resolve("libpeartube_native_ffi.so").readText())
        assertEquals("libcxx-armv7", prebuiltOut.resolve("libc++_shared.so").readText())

        val localFixture = createFixture(legacyLockJson)
        val localCheckout = File(localFixture.checkout, "local-native").apply { mkdirs() }
        val localTask = executeTask(
            localFixture,
            variant = "release",
            buildType = "release",
            abi = "armeabi-v7a",
            local = localCheckout.absolutePath,
        )
        val localCalls = readSyncInvocations(localFixture.syncLog)
        assertEquals(1, localCalls.size)
        assertEquals(
            listOf("fetch", "--local", localCheckout.absolutePath, "android-armv7", "header"),
            localCalls[0].take(5),
        )
        val localOut = localTask.libsDir.get().asFile.resolve("armeabi-v7a")
        assertEquals("local:android-armv7", localOut.resolve("libpeartube_native_ffi.so").readText())
    }

    @Test
    fun rejectsUnsupportedAbi() {
        val fixture = createFixture(armv7LockJson)
        try {
            executeTask(fixture, variant = "release", buildType = "release", abi = "x86_64")
            fail("Expected GradleException for unsupported ABI")
        } catch (error: GradleException) {
            assertTrue(error.message.orEmpty().contains("x86_64"))
        }
    }

    @Test
    fun resolveNativeAssetSpecHandlesMissingArmv7() {
        val lock = groovy.json.JsonSlurper().parseText(legacyLockJson) as Map<*, *>
        val spec = resolveNativeAssetSpec(lock, "armeabi-v7a", "release", null, null)
        assertEquals("android-armv7", spec.assetKey)
        assertNull(spec.libraryFile)
    }
}
