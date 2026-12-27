package com.peartube.receiver

import com.peartube.app.CatalogTitleDetail
import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.LibraryTile
import com.peartube.app.WatchProgress
import com.peartube.app.downloadingLabel
import com.peartube.app.isDownloading
import com.peartube.app.isSaved
import com.peartube.app.plural
import com.peartube.shared.clock
import com.peartube.shared.formatBytes
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale

/** What the title pages say. A fact that is not known is left out: no caller shows a placeholder for it. */

/** The line under the title: years, state or length, and genres. */
internal fun tvTitleFacts(detail: CatalogTitleDetail?, isSeries: Boolean, year: Int?, runtimeMs: Long?): List<String> {
    val years = detail?.releaseInfo?.takeIf { isSeries && it.isNotBlank() } ?: year?.takeIf { it > 0 }?.toString()
    val second = if (isSeries) {
        detail?.status
    } else {
        runtimeMs?.takeIf { it > 0L }?.let(TvClockLogic::formatDurationShort)
    }
    return listOfNotNull(years, second, detail?.genres?.take(3)?.joinToString(", ")).filter { it.isNotBlank() }
}

internal data class TvCredit(val label: String, val value: String)

/** The credits in their two columns. */
internal fun tvCredits(detail: CatalogTitleDetail?): Pair<List<TvCredit>, List<TvCredit>> {
    if (detail == null) return emptyList<TvCredit>() to emptyList()
    fun people(one: String, many: String, names: List<String>) =
        TvCredit(if (names.size > 1) many else one, names.joinToString(", "))
    val left = listOf(
        TvCredit("Cast", detail.cast.take(12).joinToString(", ")),
        people("Writer", "Writers", detail.writer),
        TvCredit("Awards", detail.awards.takeUnless { it.equals("N/A", ignoreCase = true) }.orEmpty()),
    )
    val right = listOf(
        people("Director", "Directors", detail.director),
        TvCredit(if (',' in detail.country) "Countries" else "Country", detail.country),
    )
    return left.filter { it.value.isNotBlank() } to right.filter { it.value.isNotBlank() }
}

private val EPISODE_DATE = DateTimeFormatter.ofPattern("MMM d, yyyy", Locale.ENGLISH)

/** "Aug 1, 2011" for "2011-08-01T07:00:00.000Z", or blank. */
internal fun tvEpisodeDate(released: String): String = try {
    LocalDate.parse(released.take(10)).format(EPISODE_DATE)
} catch (_: DateTimeParseException) {
    ""
}

/** "7.7 / 10", or blank when there is no score. Its source is not known, so it has no name. */
internal fun tvEpisodeScore(rating: String): String {
    val score = rating.toDoubleOrNull()?.takeIf { it > 0.0 && it <= 10.0 } ?: return ""
    return "%.1f / 10".format(Locale.ROOT, score)
}

/** How far an episode was watched. [partial] is the rule of the record this came from. */
internal data class TvWatchSpot(val positionMs: Long, val durationMs: Long, val partial: Boolean) {
    val fraction: Float
        get() = if (partial && durationMs > 0L) (positionMs.toFloat() / durationMs).coerceIn(0f, 1f) else 0f
}

/** The library's own record wins over the list of recently watched titles, once it has a position. */
internal fun tvWatchSpot(progress: WatchProgress?, recent: TvRecentWatchItem?): TvWatchSpot? = when {
    progress != null && progress.positionMs > 0L ->
        TvWatchSpot(progress.positionMs, progress.durationMs, progress.partial)
    recent != null && recent.positionMs > 0L ->
        TvWatchSpot(recent.positionMs, recent.durationMs, TvRecentWatchLogic.resumePositionMs(recent) > 0L)
    else -> null
}

/** The copy that Resume or Play starts: the one that was stopped last, else the first. */
internal fun tvResumeCopy(tile: LibraryTile, history: Map<String, WatchProgress>): Entry? =
    tile.items.map { it.entry }
        .filter { history[it.key]?.partial == true }
        .maxByOrNull { history.getValue(it.key).updatedAt }
        ?: tile.items.firstOrNull()?.entry

internal data class TvEpisodeMark(val label: String, val progress: Float = 0f)

/**
 * The mark on every episode of a show, in show order. [current] is the episode the show goes on with; the first
 * episode from there that nobody started is next, once anything of the show was watched.
 */
internal fun tvEpisodeMarks(spots: List<TvWatchSpot?>, current: Int): List<TvEpisodeMark?> {
    val started = spots.any { it != null && it.positionMs > 0L }
    val next = if (started && current in spots.indices) {
        (current..spots.lastIndex).firstOrNull { (spots[it]?.positionMs ?: 0L) <= 0L }
    } else {
        null
    }
    return spots.mapIndexed { index, spot ->
        when {
            index == next -> TvEpisodeMark("Up next")
            spot == null || spot.positionMs <= 0L -> null
            spot.partial -> TvEpisodeMark("▶ ${clock(spot.positionMs)}", spot.fraction)
            else -> TvEpisodeMark("✓ Watched")
        }
    }
}

/** Library entries of these kinds come from other people's devices. */
private val SHARED_KINDS = setOf("channel", "watch", "peartube-library", "peartube-global")

private fun isShared(entry: Entry): Boolean = !isSaved(entry) && entry.sourceKind.lowercase(Locale.ROOT) in SHARED_KINDS

/** Where the copies of a title are. Counts shared copies by their origin only, never as "all but one". */
internal fun tvAvailability(copies: List<Entry>, savedLocally: Boolean = false, inLibrary: Boolean = false): List<String> {
    val saved = savedLocally || copies.any(::isSaved)
    val shared = copies.count(::isShared)
    val labels = listOfNotNull(
        "Saved on this TV".takeIf { saved },
        plural(shared, "shared copy", "shared copies").takeIf { shared > 0 },
    )
    return labels.ifEmpty { if (inLibrary || copies.isNotEmpty()) listOf("In your library") else emptyList() }
}

private val QUALITY_RE = Regex("""\b(2160p|4k|uhd|1440p|1080p|720p|576p|480p)\b""", RegexOption.IGNORE_CASE)

/** The picture size that a release name gives, or blank. */
internal fun tvReleaseQuality(name: String): String {
    val found = QUALITY_RE.find(name)?.value?.lowercase(Locale.ROOT) ?: return ""
    return if (found == "2160p" || found == "uhd" || found == "4k") "4K" else found
}

private val RELEASE_TAGS_RE = Regex("""\b(?:(?:19|20)\d{2}|s\d{1,2}(?:e\d{1,3})?|\d{3,4}p|4k|uhd)\b""", RegexOption.IGNORE_CASE)
private val RELEASE_WORD_RE = Regex("""\p{L}+""")
private val SUBTITLE_WORDS = setOf("sub", "subs", "subbed", "subtitles")
private val LANGUAGE_WORDS = mapOf(
    "eng" to "English", "english" to "English",
    "ita" to "Italian", "italian" to "Italian",
    "fre" to "French", "fra" to "French", "french" to "French", "truefrench" to "French", "vff" to "French",
    "ger" to "German", "deu" to "German", "german" to "German",
    "spa" to "Spanish", "esp" to "Spanish", "spanish" to "Spanish", "castellano" to "Spanish", "latino" to "Spanish",
    "por" to "Portuguese", "portuguese" to "Portuguese", "dublado" to "Portuguese",
    "rus" to "Russian", "russian" to "Russian",
    "jpn" to "Japanese", "jap" to "Japanese", "japanese" to "Japanese",
    "kor" to "Korean", "korean" to "Korean",
    "chi" to "Chinese", "chinese" to "Chinese", "mandarin" to "Chinese",
    "hin" to "Hindi", "hindi" to "Hindi",
    "multi" to "Several languages",
)

/**
 * The spoken languages that a release name gives. Only the tags after the title count: "The Italian Job 2003" names
 * no language. A language after "sub" is a subtitle.
 */
internal fun tvReleaseLanguages(name: String): List<String> {
    val tags = RELEASE_TAGS_RE.find(name) ?: return emptyList()
    val found = LinkedHashSet<String>()
    var subtitles = false
    for (match in RELEASE_WORD_RE.findAll(name, tags.range.last + 1)) {
        val word = match.value.lowercase(Locale.ROOT)
        val language = LANGUAGE_WORDS[word]
        when {
            language == null -> subtitles = word in SUBTITLE_WORDS
            !subtitles -> found += language
        }
    }
    return found.toList()
}

/** Whether and how a release from a search can play now. */
internal fun tvCandidateAvailability(candidate: ExternalCandidate): String = when {
    candidate.cached -> "Ready to play"
    candidate.kind.equals("nzb", ignoreCase = true) -> "From Usenet"
    candidate.seeders > 0 -> plural(candidate.seeders, "person sharing", "people sharing")
    candidate.relays > 0 -> "On ${plural(candidate.relays, "relay", "relays")}"
    candidate.isP2pMagnet || candidate.kind.equals("magnet", ignoreCase = true) -> "Shared copy"
    else -> "Online stream"
}

/** Language, then availability. The row shows the quality in its own box. */
internal fun tvCandidateLine(candidate: ExternalCandidate): String =
    (tvReleaseLanguages(candidate.filename.ifBlank { candidate.title }) + tvCandidateAvailability(candidate))
        .joinToString(" · ")

/** One library copy: quality, language, availability and size. */
internal fun tvCopyLine(entry: Entry): String {
    val where = if (isDownloading(entry)) listOf(downloadingLabel(listOf(entry))) else tvAvailability(listOf(entry))
    val what = listOf(tvReleaseQuality(entry.title)) + tvReleaseLanguages(entry.title)
    return (what + where + entry.size.takeIf { it > 0L }?.let(::formatBytes).orEmpty())
        .filter { it.isNotBlank() }
        .joinToString(" · ")
}

/** A copy that relays offer: quality, language, how many relays have it, and size. */
internal fun tvSharedLine(title: String, size: Long, relays: Int): String =
    (listOf(tvReleaseQuality(title)) + tvReleaseLanguages(title) + listOf(
        if (relays > 0) "On ${plural(relays, "relay", "relays")}" else "Shared copy",
        if (size > 0L) formatBytes(size) else "",
    )).filter { it.isNotEmpty() }.joinToString(" · ")

private val YOUTUBE_ID_RE = Regex("[A-Za-z0-9_-]{11}")

/** The first trailer that this app can play: a video link it knows, or a bare YouTube id. */
internal fun tvTrailer(trailers: List<String>): TvStateLogic.DirectExternalVideoUrlMatch? =
    trailers.firstNotNullOfOrNull { raw ->
        val clean = raw.trim()
        TvStateLogic.detectDirectExternalVideoUrl(
            if (YOUTUBE_ID_RE.matches(clean)) "https://www.youtube.com/watch?v=$clean" else clean,
        )
    }

/** The name of the screen that Back opens. */
internal fun tvBackLabel(state: TvNavState): String = when (val to = state.backStack.dropLast(1).lastOrNull()) {
    null -> "Back"
    TvRoute.Main -> state.activeTab.label
    TvRoute.WatchHistory -> "History"
    is TvRoute.TitleDetail -> to.fallbackTitle.ifBlank { "Back" }
    is TvRoute.ShelfBrowse -> to.title.ifBlank { "Back" }
    is TvRoute.CreatorChannel -> to.fallbackName.ifBlank { "Back" }
    is TvRoute.ExternalVideo -> to.fallbackTitle.ifBlank { "Back" }
    else -> "Back"
}
