package com.peartube.app

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.content.FileProvider
import com.peartube.shared.BuildProvenance
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.time.Instant

/**
 * Settings > Copy / Share diagnostics. The JS engine keeps a redacted log (src/diagnostics.js) in its node folder and
 * answers the `diagnostics` call with it; this side adds the build, the Android version and the last app crash. When the
 * engine does not answer (stuck, or the Rust engine, which has no such call), the export reads the engine's log file
 * itself, so a hang still leaves evidence. Nothing here may carry a key, a recovery phrase, a token or an address.
 *
 * Other platforms reuse the same two halves: iOS and desktop call the same `diagnostics` worker method and fall back to
 * `<storage>/diagnostics.log`; TV can fetch `GET /v1/diagnostics` from its relay with the owner token.
 */
object Diagnostics {
    /** src/diagnostics.js LOG_FILE, rotated to `.1` at 256 KiB: JSON lines `{ts, level, area, msg, fields?}`. */
    const val ENGINE_LOG = "diagnostics.log"
    const val CRASH_FILE = "crash.json"
    private const val TAIL_LINES = 500
    private const val CRASH_MAX = 16_000

    /** Where the crash file lives: outside the node folder, which must stay empty until the engine adopts it. */
    fun crashDir(context: Context): File = File(context.noBackupFilesDir, "diagnostics")

    /**
     * Writes an uncaught exception to [dir]/crash.json, then hands it to the handler that was installed before (the
     * system's, which kills the process). The next export shows it, so a crash that closes the app is not lost.
     */
    fun installCrashCapture(dir: File) {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            runCatching { recordCrash(dir, thread.name, error, System.currentTimeMillis()) }
                .onFailure { System.err.println("PearTube crash capture failed: $it") }
            previous?.uncaughtException(thread, error)
        }
    }

    fun recordCrash(dir: File, thread: String, error: Throwable, atMs: Long) {
        dir.mkdirs()
        val crash = JSONObject()
            .put("at", Instant.ofEpochMilli(atMs).toString())
            .put("thread", redact(thread))
            .put("error", redact(error.stackTraceToString().take(CRASH_MAX)))
        File(dir, CRASH_FILE).writeText(crash.toString())
    }

    fun lastCrash(dir: File): JSONObject? =
        File(dir, CRASH_FILE).takeIf { it.isFile }?.let { runCatching { JSONObject(it.readText()) }.getOrNull() }

    /** The newest [max] events of the engine's log files, oldest first. A line cut short by a kill is skipped. */
    fun engineLogTail(nodeDir: File, max: Int = TAIL_LINES): JSONArray {
        val lines = listOf("$ENGINE_LOG.1", ENGINE_LOG)
            .map { File(nodeDir, it) }
            .filter { it.isFile }
            .flatMap { it.readLines() }
            .takeLast(max)
        val out = JSONArray()
        for (line in lines) runCatching { JSONObject(line) }.getOrNull()?.let { out.put(it) }
        return out
    }

    fun device(): JSONObject = JSONObject()
        .put("android", Build.VERSION.RELEASE)
        .put("sdk", Build.VERSION.SDK_INT)
        .put("model", Build.MODEL)
        .put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "unknown")

    /**
     * The export: build and device, the last app crash, and the engine's report, or when [engine] is null (it did not
     * answer) [engineError] and the tail of its log files read from [nodeDir].
     */
    fun export(
        build: BuildProvenance,
        device: JSONObject,
        engine: JSONObject?,
        engineError: String?,
        nodeDir: File,
        crashDir: File,
        nowMs: Long = System.currentTimeMillis(),
    ): String {
        val app = JSONObject()
            .put("version", build.version)
            .put("commit", build.source)
            .put("engine", build.engineLabel)
            .put("buildType", build.buildType)
        val out = JSONObject()
            .put("format", 1)
            .put("exportedAt", Instant.ofEpochMilli(nowMs).toString())
            .put("app", app)
            .put("device", device)
            .put("lastCrash", lastCrash(crashDir) ?: JSONObject.NULL)
        if (engine != null) {
            out.put("engine", engine)
        } else {
            out.put("engineError", redact(engineError ?: "no answer"))
            out.put("engineLog", engineLogTail(nodeDir))
        }
        return out.toString(2)
    }

    /**
     * A new file in [dir] for one export, under a name no earlier export used. Earlier exports are deleted and returned,
     * so the caller can revoke their grants: an app that got one export can never read a later one through its URI.
     */
    fun nextExportFile(dir: File): Pair<File, List<File>> {
        dir.mkdirs()
        val earlier = dir.listFiles()?.filter { it.isFile && it.delete() }.orEmpty()
        return File(dir, "peartube-diagnostics-${java.util.UUID.randomUUID().toString().take(8)}.json") to earlier
    }

    /**
     * Shares [text] as a .json file through the system share sheet (FileProvider `<package>.diagnostics`). Returns why it
     * could not, or null: a full cache must leave Settings with a note, not crash it.
     */
    fun share(context: Context, text: String): String? {
        val authority = "${context.packageName}.diagnostics"
        val (file, earlier) = nextExportFile(File(context.cacheDir, "diagnostics"))
        for (old in earlier) {
            context.revokeUriPermission(
                FileProvider.getUriForFile(context, authority, old),
                Intent.FLAG_GRANT_READ_URI_PERMISSION,
            )
        }
        try {
            file.writeText(text)
        } catch (e: IOException) {
            file.delete()
            return "PearTube couldn't save the file. Use Copy diagnostics instead."
        }
        val uri = FileProvider.getUriForFile(context, authority, file)
        val send = Intent(Intent.ACTION_SEND)
            .setType("application/json")
            .putExtra(Intent.EXTRA_STREAM, uri)
            .putExtra(Intent.EXTRA_SUBJECT, "PearTube diagnostics")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newRawUri("PearTube diagnostics", uri)
        context.startActivity(Intent.createChooser(send, "Share diagnostics"))
        return null
    }

    private val UUID = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", RegexOption.IGNORE_CASE)

    // The engine's rules (src/diagnostics.js) for what Kotlin itself writes: crash traces and the engine's failure.
    private val RULES: List<Pair<Regex, (MatchResult) -> String>> = listOf(
        Regex("/data/(?:user/\\d+|data)/[^/\\s\"']+") to { _ -> "<app>" },
        Regex("/storage/emulated/\\d+") to { _ -> "<sdcard>" },
        Regex("\\bbearer\\s+[^\\s\"']+", RegexOption.IGNORE_CASE) to { _ -> "Bearer <secret>" },
        Regex(
            "([?&;](?:token|key|secret|auth|sig|signature|password|apikey|api_key|access_token)[^=&\\s]*=)[^&\\s\"']+",
            RegexOption.IGNORE_CASE,
        ) to { m -> "${m.groupValues[1]}<secret>" },
        Regex("[\\w.+-]+@[\\w-]+\\.[\\w.-]+") to { _ -> "<email>" },
        Regex("\\b(?:[a-z]{3,8}[\\s,]+){11,}[a-z]{3,8}\\b", RegexOption.IGNORE_CASE) to { _ -> "<phrase>" },
        Regex("(?=[\\w+=-]*\\d)(?=[\\w+=-]*[a-zA-Z])[\\w+=-]{32,}") to
            { m -> if (UUID.matches(m.value)) m.value else "<secret>" },
        Regex("\\b(?!127\\.)(?:\\d{1,3}\\.){3}\\d{1,3}\\b") to { _ -> "<ip>" },
        // IPv6 (and MAC) addresses: 3+ colons or a `::`, never `::1`. Clock times (12:34:56) have 2 colons and stay.
        Regex("(?<![\\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\\w:])", RegexOption.IGNORE_CASE) to
            { m -> if (m.value == "::1" || (m.value.count { it == ':' } < 3 && "::" !in m.value)) m.value else "<ip>" },
    )

    fun redact(text: String): String = RULES.fold(text) { acc, (re, to) -> re.replace(acc, to) }
}

/** This build's provenance, from the BuildConfig fields Gradle sets (buildSrc BuildProvenance.kt). */
internal fun appBuildProvenance() = BuildProvenance(
    versionName = BuildConfig.VERSION_NAME,
    versionCode = BuildConfig.VERSION_CODE,
    sourceCommit = BuildConfig.SOURCE_COMMIT,
    sourceModified = BuildConfig.SOURCE_MODIFIED,
    engine = BuildConfig.ENGINE,
    nativeCommit = BuildConfig.NATIVE_COMMIT,
    buildType = BuildConfig.BUILD_TYPE,
)
