package com.peartube.app

import android.app.Application
import com.peartube.shared.BuildProvenance
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files

/**
 * Settings > Share diagnostics on a release phone whose engine is stuck: the export still carries the engine's log, read
 * from the node folder, and the crash that closed the app last time; neither holds a key, a recovery phrase or an
 * address. Diagnostics is reached by reflection so this file compiles before Diagnostics.kt exists.
 */
class DiagnosticsExportTest {
    private val key = "9f".repeat(32)
    private val phrase = "legal winner thank year wave sausage worth useful legal winner thank yellow"
    private val diagnostics: Any? =
        runCatching { Class.forName("com.peartube.app.Diagnostics").getField("INSTANCE").get(null) }.getOrNull()

    private fun call(name: String, vararg args: Any?): Any? {
        val target = diagnostics
        assertNotNull("com.peartube.app.Diagnostics exists", target)
        val method = requireNotNull(target).javaClass.methods.first { it.name == name && it.parameterCount == args.size }
        return method.invoke(target, *args)
    }

    private val build = BuildProvenance("1.4.0", 140, "abc1234", false, "js", "", "release")
    private val device = JSONObject().put("android", "16").put("sdk", 36).put("model", "Pixel 9 Pro").put("abi", "arm64-v8a")

    private fun engineLine(level: String, area: String, msg: String, fields: JSONObject? = null) =
        JSONObject().put("ts", "2026-12-12T09:00:00.000Z").put("level", level).put("area", area).put("msg", msg)
            .apply { if (fields != null) put("fields", fields) }.toString()

    @Test
    fun aStuckEngineStillExportsItsLogAndTheLastCrashWithoutSecrets() {
        val root = Files.createTempDirectory("peartube-diagnostics").toFile()
        val nodeDir = File(root, "node").apply { mkdirs() }
        val crashDir = File(root, "diagnostics")
        File(nodeDir, "diagnostics.log.1").writeText(engineLine("info", "node", "storage open") + "\n")
        File(nodeDir, "diagnostics.log").writeText(
            listOf(
                engineLine("info", "channel", "opening", JSONObject().put("founding", false).put("guest", false)),
                engineLine(
                    "warn", "acquire", "job failed",
                    JSONObject().put("jobId", "0b9d4c3e-1111-4a2b-9c3d-5e6f7a8b9c0d").put("code", "CHANNEL_NOT_WRITABLE")
                        .put("reason", "This device cannot add to this channel yet."),
                ),
                engineLine("warn", "rpc", "call still running", JSONObject().put("method", "createChannel").put("ms", 15000)),
            ).joinToString("\n", postfix = "\n") + "{\"ts\":\"2026-12-12T09:00:0", // the line a kill cut short
        )

        // The app crashes: the capture writes crash.json, then the handler before it (the system's) still runs.
        val original = Thread.getDefaultUncaughtExceptionHandler()
        var chained: Throwable? = null
        val crash = IllegalStateException(
            "vault $key: $phrase; peer 192.168.1.20",
            IllegalArgumentException("Unsupported flag (?U) in \\s+"),
        )
        try {
            Thread.setDefaultUncaughtExceptionHandler { _, e -> chained = e }
            call("installCrashCapture", crashDir)
            Thread.getDefaultUncaughtExceptionHandler()?.uncaughtException(Thread.currentThread(), crash)
        } finally {
            Thread.setDefaultUncaughtExceptionHandler(original)
        }
        assertSame("the system's handler still runs", crash, chained)
        val crashText = File(crashDir, "crash.json").readText()
        assertTrue(crashText.contains("IllegalStateException") && crashText.contains("Unsupported flag (?U)"))

        // Next start, the engine does not answer: the export reads its log files and carries the crash.
        val text = call(
            "export", build, device, null, "The engine did not answer within 5 s", nodeDir, crashDir, 1_797_000_000_000L,
        ) as String
        for (secret in listOf(key, phrase, "192.168.1.20")) {
            assertFalse("the export leaks $secret", text.contains(secret))
            assertFalse("crash.json leaks $secret", crashText.contains(secret))
        }
        val out = JSONObject(text)
        assertEquals("abc1234", out.getJSONObject("app").getString("commit"))
        assertEquals("Pixel 9 Pro", out.getJSONObject("device").getString("model"))
        assertEquals("The engine did not answer within 5 s", out.getString("engineError"))
        assertFalse(out.has("engine"))
        val log = out.getJSONArray("engineLog")
        assertEquals(
            listOf("storage open", "opening", "job failed", "call still running"),
            (0 until log.length()).map { log.getJSONObject(it).getString("msg") },
        )
        assertTrue(out.getJSONObject("lastCrash").getString("error").contains("vault <secret>: <phrase>; peer <ip>"))
        // The sample in the PR body.
        File("build/diagnostics-sample.json").apply { parentFile?.mkdirs() }.writeText(text)
    }

    @Test
    fun anAnsweringEngineReplacesTheFileTail() {
        val root = Files.createTempDirectory("peartube-diagnostics").toFile()
        File(root, "diagnostics.log").writeText(engineLine("info", "node", "open") + "\n")
        val engine = JSONObject().put("format", 1).put("log", org.json.JSONArray())
        val out = JSONObject(
            call("export", build, device, engine, null, root, File(root, "none"), 1_797_000_000_000L) as String,
        )
        assertEquals(1, out.getJSONObject("engine").getInt("format"))
        assertFalse(out.has("engineLog"))
        assertTrue(out.isNull("lastCrash"))
    }

    // A share grant follows the URI: reusing one file name would hand a later export to every app that got an
    // earlier one.
    @Test
    fun everyExportGetsANewFileAndEarlierOnesAreRemoved() {
        val dir = File(Files.createTempDirectory("peartube-diagnostics").toFile(), "diagnostics")
        val (first, none) = call("nextExportFile", dir) as Pair<*, *>
        assertEquals(emptyList<File>(), none)
        (first as File).writeText("{}")
        val (second, earlier) = call("nextExportFile", dir) as Pair<*, *>
        assertTrue("a new name", (second as File).name != first.name)
        assertEquals(listOf(first), earlier)
        assertFalse("the earlier export is gone", first.exists())
    }
}

/** Settings > Share diagnostics when the cache cannot take the file: a note instead of a crash. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class DiagnosticsShareTest {
    @Test
    fun aCacheThatCannotTakeTheFileReturnsANoteInsteadOfThrowing() {
        val context = RuntimeEnvironment.getApplication()
        // A file where the export folder goes: nothing can be written under it, as on a full cache.
        File(context.cacheDir, "diagnostics").apply { deleteRecursively(); writeText("") }
        val diagnostics = runCatching { Class.forName("com.peartube.app.Diagnostics").getField("INSTANCE").get(null) }
            .getOrNull()
        assertNotNull("com.peartube.app.Diagnostics exists", diagnostics)
        val share = requireNotNull(diagnostics).javaClass.methods.first { it.name == "share" }
        val note = runCatching { share.invoke(diagnostics, context, "{}") }
        assertTrue("share does not throw: ${note.exceptionOrNull()?.cause}", note.isSuccess)
        assertEquals("PearTube couldn't save the file. Use Copy diagnostics instead.", note.getOrNull())
    }
}
