package com.peartube.app

import java.util.Locale

enum class SoulseekQualityFilter(val label: String) {
    All("All"),
    Lossless("Lossless"),
    HiRes("Hi-Res 24-bit"),
    Mp3("MP3"),
}

enum class SoulseekSortOrder(val label: String) {
    BestMatch("Best match"),
    HighestQuality("Quality"),
    MostTracks("Most files"),
    ShortestQueue("Shortest queue"),
}

object SoulseekBrowserLogic {
    private val LOSSLESS_EXTS = setOf("flac", "alac", "wav", "aif", "aiff", "ape", "wv", "dsf", "dff")
    private val LOSSLESS_LABELS = listOf("flac", "alac", "wav", "aiff", "ape", "wv", "dsd", "lossless")
    private val HI_RES_LABELS = listOf("24-bit", "24bit", "24/", "96khz", "192khz", "88.2khz", "dsd")
    private val PERMANENT_ERRORS = listOf(
        "not configured",
        "invalid credentials",
        "login rejected",
        "invalid password",
        "invalidpass",
        "unavailable",
        "query is required",
        "username is required",
    )

    fun isLossless(candidate: SoulseekAlbumCandidate): Boolean {
        val quality = candidate.quality.lowercase(Locale.ROOT)
        return LOSSLESS_LABELS.any { it in quality } || candidate.files.any { path ->
            path.substringAfterLast('.', "").lowercase(Locale.ROOT) in LOSSLESS_EXTS
        }
    }

    fun isHiRes(candidate: SoulseekAlbumCandidate): Boolean {
        val quality = candidate.quality.lowercase(Locale.ROOT)
        return HI_RES_LABELS.any { it in quality }
    }

    fun isMp3(candidate: SoulseekAlbumCandidate): Boolean = !isLossless(candidate) && hasMp3(candidate)

    private fun hasMp3(candidate: SoulseekAlbumCandidate): Boolean {
        val quality = candidate.quality.lowercase(Locale.ROOT)
        return "mp3" in quality || "320" in quality ||
            candidate.files.any { it.substringAfterLast('.', "").equals("mp3", ignoreCase = true) }
    }

    fun qualityScore(candidate: SoulseekAlbumCandidate): Int {
        var score = when {
            isHiRes(candidate) -> 400
            isLossless(candidate) -> 300
            candidate.quality.contains("320", ignoreCase = true) -> 200
            hasMp3(candidate) -> 150
            else -> 100
        }
        if (candidate.slotsOpen == true) score += 20
        if (candidate.queue == 0) score += 10
        return score
    }

    fun filterAndSort(
        items: List<SoulseekAlbumCandidate>,
        qualityFilter: SoulseekQualityFilter = SoulseekQualityFilter.All,
        openSlotsOnly: Boolean = false,
        sortOrder: SoulseekSortOrder = SoulseekSortOrder.BestMatch,
    ): List<SoulseekAlbumCandidate> {
        val filtered = items.filterTo(ArrayList()) { item ->
            if (openSlotsOnly && item.slotsOpen != true) return@filterTo false
            when (qualityFilter) {
                SoulseekQualityFilter.All -> true
                SoulseekQualityFilter.Lossless -> isLossless(item)
                SoulseekQualityFilter.HiRes -> isHiRes(item)
                SoulseekQualityFilter.Mp3 -> isMp3(item)
            }
        }
        val order = when (sortOrder) {
            SoulseekSortOrder.BestMatch -> return filtered
            SoulseekSortOrder.HighestQuality -> compareByDescending<SoulseekAlbumCandidate> { qualityScore(it) }
                .thenBy { it.queue ?: Int.MAX_VALUE }
                .thenByDescending { it.fileCount }
            SoulseekSortOrder.MostTracks -> compareByDescending<SoulseekAlbumCandidate> { it.fileCount }
                .thenByDescending { qualityScore(it) }
            SoulseekSortOrder.ShortestQueue -> compareByDescending<SoulseekAlbumCandidate> { it.slotsOpen == true }
                .thenBy { it.queue ?: Int.MAX_VALUE }
                .thenByDescending { qualityScore(it) }
        }
        filtered.sortWith(order)
        return filtered
    }

    fun cleanFileLabel(rawPath: String): String =
        rawPath.replace('\\', '/').trimEnd('/').substringAfterLast('/').ifBlank { rawPath }

    fun isRetryableSearchError(message: String?): Boolean {
        val error = message?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return PERMANENT_ERRORS.none { it in error }
    }
}
