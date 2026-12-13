package com.peartube.shared

/**
 * Where an installed build comes from, for the "About this build" row in Settings and for bug reports.
 * Each app fills it from its BuildConfig, which Gradle sets at build time (buildSrc BuildProvenance.kt):
 * [sourceCommit] is empty when the build had no git, and [nativeCommit] is empty for the JS engine.
 */
data class BuildProvenance(
    val versionName: String,
    val versionCode: Int,
    val sourceCommit: String,
    val sourceModified: Boolean,
    val engine: String,
    val nativeCommit: String,
    val buildType: String,
) {
    val version: String get() = "$versionName ($versionCode)"

    val source: String
        get() = when {
            sourceCommit.isEmpty() -> "unknown"
            sourceModified -> "$sourceCommit (modified)"
            else -> sourceCommit
        }

    val engineLabel: String
        get() = if (engine == "rust") "Rust, native ${nativeCommit.ifEmpty { "unknown" }}" else "JS"

    /** The labelled values the Settings row shows, in order. */
    val rows: List<Pair<String, String>>
        get() = listOf("Version" to version, "Commit" to source, "Engine" to engineLabel, "Build" to buildType)

    /** Everything in [rows] as one line, for the clipboard. */
    val summary: String
        get() = "PearTube $version · commit $source · engine $engineLabel · $buildType"
}
