package com.peartube.app

import com.peartube.shared.formatBytes
import java.text.Normalizer
import java.util.Locale
import kotlin.math.max
import kotlin.math.roundToLong
import kotlin.random.Random

enum class LibraryKind {
    Movie,
    Series,
    Album,
    Clip,
}

enum class TrackSort(val label: String) {
    LibraryOrder("Library order"),
    Title("Title"),
    Artist("Artist"),
    Album("Album"),
    Quality("Quality"),
    Size("Size"),
}

data class TileItem(
    val entry: Entry,
    val season: Int? = null,
    val episode: Int? = null,
    val copies: Int = 1,
    val alts: List<Entry> = emptyList(),
) {
    /** A track answers to its own entry key and the key of every copy merged into it. */
    fun matches(key: String?): Boolean = key != null && (entry.key == key || alts.any { it.key == key })
}

data class LibraryTile(
    val key: String,
    val kind: LibraryKind,
    val imdb: String? = null,
    val title: String,
    val artist: String = "",
    val album: String = "",
    val releases: Int = 1,
    val keys: List<String> = emptyList(),
    /** The keys of every release merged into this album; [key] is the first. */
    val releaseKeys: List<String> = emptyList(),
    val items: List<TileItem> = emptyList(),
    val saved: Int = 0,
    val partial: Boolean = false,
    val seed: Long = 0L,
    val hue: Int = 0,
) {
    val allSaved: Boolean get() = items.isNotEmpty() && saved == items.size
    val totalSize: Long get() = items.sumOf { it.entry.size }
    val isYoutubeOnly: Boolean get() = kind == LibraryKind.Album && items.isNotEmpty() && items.all { isYt(it.entry) }
    val monogramText: String get() = monogram(if (kind == LibraryKind.Album) album.ifBlank { title } else title)
    val year: String? get() = items.firstNotNullOfOrNull { it.entry.year }

    /**
     * The one identity rule for a tile: its key, any release merged into it, or any copy's entry key,
     * including copies that moved into a track's alts.
     */
    fun matches(key: String): Boolean =
        this.key == key || key in releaseKeys || key in keys || items.any { it.matches(key) }
}

data class ArtistGroup(
    val key: String,
    val name: String,
    val albums: List<LibraryTile>,
    val tracks: List<TrackRow>,
) {
    val albumCount: Int get() = albums.size
    val trackCount: Int get() = tracks.size
}

data class TrackRow(
    val album: LibraryTile,
    val item: TileItem,
    val quality: String? = null,
    val qualityScore: Int? = null,
) {
    val entry: Entry get() = item.entry
    val name: String get() = trackName(entry)
    val artist: String get() = entry.music?.artist?.takeIf { it.isNotBlank() } ?: album.artist
    val albumName: String get() = album.album.ifBlank { album.title }
    val number: String get() = trackNo(entry)
    val size: Long get() = entry.size
    val effectiveQualityLabel: String?
        get() = quality?.takeIf { it.isNotBlank() } ?: when {
            isYt(entry) -> "YouTube · AAC 128 kbps"
            isSc(entry) -> "SoundCloud"
            else -> null
        }
    val effectiveQualityScore: Int?
        get() = qualityScore?.takeIf { it > 0 } ?: when {
            isYt(entry) -> 128
            isSc(entry) -> 128
            else -> null
        }
}

data class LibraryCatalog(
    val tiles: List<LibraryTile>,
    val albums: List<LibraryTile>,
    val videos: List<LibraryTile>,
    val movies: List<LibraryTile>,
    val series: List<LibraryTile>,
    val clips: List<LibraryTile>,
    val artists: List<ArtistGroup>,
    val allTracks: List<TrackRow>,
) {
    /** The tracks that some device may have. A song that no device has is listed, but it must not stand in for a copy. */
    val reachableTracks: List<TrackRow> by lazy { allTracks.filter { !noDeviceHasIt(it.entry) } }

    // Keep persisted ids intact. Untagged tracks use entry keys, so a different winning
    // copy can change the id a heart asks about without changing the song.
    private val likeAliases by lazy {
        buildMap<String, Set<String>> {
            for (row in allTracks) {
                if (row.item.alts.isEmpty()) continue
                val id = canonicalSongId(row.name, row.artist, row.entry.key)
                if (!id.startsWith("key:")) continue
                val ids = row.item.alts.mapTo(mutableSetOf(id)) { "key:${it.key.trim()}" }
                for (alias in ids) put(alias, ids)
            }
        }
    }

    // Each copy points to the same set. Keep stored keys intact until the catalog is available.
    fun songIdentity(id: String): String =
        if (id.startsWith("key:")) likeAliases[id]?.first() ?: id else id

    fun distinctSongs(songs: List<SavedSongRecord>): List<SavedSongRecord> {
        if (songs.size < 2 || songs.none { it.id.startsWith("key:") } || likeAliases.isEmpty()) return songs
        return songs.distinctBy { songIdentity(it.id) }
    }

    fun addLikeId(ids: MutableSet<String>, id: String): Boolean {
        if (!ids.add(id)) return false
        if (id.startsWith("key:")) likeAliases[id]?.let(ids::addAll)
        return true
    }

    fun likedIds(records: List<SavedSongRecord>): MutableSet<String> =
        HashSet<String>(records.size).also { ids -> records.forEach { addLikeId(ids, it.id) } }

    fun isLiked(records: List<SavedSongRecord>, id: String): Boolean {
        val aliases = if (id.startsWith("key:")) likeAliases[id] else null
        return records.any { it.id == id || aliases?.contains(it.id) == true }
    }

    /** The tile [key] names, whether it is the tile's key, a merged release's key or a copy's entry key. */
    fun tileByKey(key: String): LibraryTile? = tiles.firstOrNull { it.key == key } ?: tiles.firstOrNull { it.matches(key) }
    fun albumByKey(key: String): LibraryTile? = albums.firstOrNull { it.key == key } ?: albums.firstOrNull { it.matches(key) }
    /**
     * [songs] of one album as the list has them now. A song stays the one that the user opened, unless no device has it:
     * then the release that has its row stands in, if artist and title are the same. A row can also join other songs.
     */
    fun asListed(songs: List<TrackItem>): List<TrackItem> {
        val album = songs.firstOrNull()?.let { albumByKey(it.albumKey) } ?: return songs
        val copies = HashMap<String, Pair<TileItem, Entry>>()
        for (row in album.items) for (copy in row.alts + row.entry) copies[copy.key] = row to copy
        fun same(a: String, b: String) = fold(a).let { it.isNotEmpty() && it == fold(b) }
        return songs.map { song ->
            val (row, own) = copies[song.key] ?: return@map song
            val listed = TrackRow(album, row).toTrackItem()
            val isSameSong = same(listed.artist, song.artist) && same(listed.title, song.title)
            if (noDeviceHasIt(own) && isSameSong) listed else song.copy(entry = own)
        }
    }
    fun artistByKey(key: String): ArtistGroup? = artists.firstOrNull { it.key == key }
    /** The library artist with songs under [name], if any: the one membership rule for follows. */
    fun libraryArtist(name: String): ArtistGroup? = artistByKey(libraryArtistKey(name))
    fun albumsByArtist(artistName: String, excludeKey: String? = null): List<LibraryTile> {
        val key = libraryArtistKey(artistName)
        return albums.filter { libraryArtistKey(it.artist) == key && (excludeKey == null || !it.matches(excludeKey)) }
    }
    fun findAlbumByMeta(title: String, artist: String = ""): LibraryTile? {
        val foldedTitle = fold(title)
        if (foldedTitle.isEmpty()) return null
        val artistKey = artist.takeIf { it.isNotBlank() }?.let(::libraryArtistKey)
        val matches = albums.filter { tile ->
            val tileTitle = fold(tile.album.ifBlank { tile.title })
            val titleMatch = tileTitle == foldedTitle
            val artistMatch = artistKey == null || libraryArtistKey(tile.artist) == artistKey
            titleMatch && artistMatch
        }
        if (matches.isEmpty()) return null
        return matches.maxWithOrNull(
            compareBy<LibraryTile>({ it.allSaved }, { it.saved }, { it.items.size }),
        )
    }

    companion object {
        val Empty = LibraryCatalog(
            tiles = emptyList(),
            albums = emptyList(),
            videos = emptyList(),
            movies = emptyList(),
            series = emptyList(),
            clips = emptyList(),
            artists = emptyList(),
            allTracks = emptyList(),
        )

        /**
         * Builds the catalog for [entries]. A tile that equals the tile [previous] had under the same key
         * comes back as that same object. Compose checks remember keys such as [allTracks] with equals on
         * the main thread, and every [TrackRow] holds its whole album, so two fresh track lists take album
         * size squared to compare. Reused tiles let those checks stop at the identity test.
         */
        fun build(entries: List<Entry>, previous: LibraryCatalog = Empty): LibraryCatalog {
            val before = previous.tiles.associateBy { it.key }
            val tiles = buildTiles(entries).map { tile -> before[tile.key]?.takeIf { it == tile } ?: tile }
            val albums = tiles.filter { it.kind == LibraryKind.Album }
            val videos = tiles.filter { it.kind != LibraryKind.Album }
            val movies = videos.filter { it.kind == LibraryKind.Movie }
            val series = videos.filter { it.kind == LibraryKind.Series }
            val clips = videos.filter { it.kind == LibraryKind.Clip }
            val artists = buildArtists(albums)
            val allTracks = albums.flatMap { album -> album.items.map { TrackRow(album, it) } }
            return LibraryCatalog(
                tiles = tiles,
                albums = albums,
                videos = videos,
                movies = movies,
                series = series,
                clips = clips,
                artists = artists,
                allTracks = allTracks,
            )
        }
    }
}

private val IMDB_RE = Regex("^imdb:(tt[0-9]+)(?::s([0-9]+)e([0-9]+))?$")
private val TRAILING_EP_RE = Regex("\\s+S[0-9]+E[0-9]+$", RegexOption.IGNORE_CASE)
private val TRAILING_PAREN_YEAR_RE = Regex("\\s+\\((19|20)[0-9]{2}\\)$")
private val NON_WORD_RE = Regex("[^\\p{L}\\p{N}\\p{M}]+")

internal fun cleanCinemaTitle(rawTitle: String, baseTitle: String, year: String?): String {
    var cleaned = baseTitle.ifBlank { rawTitle }.trim()
    cleaned = cleaned.replace(TRAILING_EP_RE, "").trim()
    if (!year.isNullOrBlank()) {
        val y = Regex.escape(year.trim())
        val stripped = cleaned
            .replace(Regex("\\s*\\($y\\)$"), "")
            .replace(Regex("\\s+$y$"), "")
            .trim()
        if (stripped.isNotEmpty()) cleaned = stripped
    } else {
        val stripped = cleaned.replace(TRAILING_PAREN_YEAR_RE, "").trim()
        if (stripped.isNotEmpty()) cleaned = stripped
    }
    return cleaned.ifBlank { rawTitle.trim() }
}
private val MONOGRAM_SPLIT_RE = Regex("[\\s·:/-]+")
private val SMALL_WORDS = setOf(
    "a", "an", "the", "of", "and", "in", "on", "to", "for",
    "le", "la", "les", "de", "der", "die", "das",
)

fun isYt(e: Entry): Boolean = e.id.startsWith("yt:")

fun isSc(e: Entry): Boolean = e.id.startsWith("sc:")

/** Saved on device (Tier 1): owned, or downloaded whole by the user. A fully cached stream is volunteer cache, not saved. */
fun isSaved(e: Entry): Boolean = e.local

/** True when a lookup of [e] ended well and found no device that has it, and this device has no whole copy. */
fun noDeviceHasIt(e: Entry): Boolean = e.swarmState.equals("settled", ignoreCase = true) && e.playable == false

/**
 * True when [e] carries a structurally streamable target (local/remote P2P blob or valid external
 * stream). Does not require `local` or `cachedBytes >= size` so genuine remote uncached P2P swarm
 * entries remain visible and streamable.
 *
 * A swarm we actually probed that reports no seeders and no complete local copy cannot play now, so the
 * external/Discover fallback takes over. While the swarm is still 'discovering' or 'idle' (or an older engine
 * sent no field), the structural rule holds, so a cold boot never flickers the library empty.
 */
fun isStreamableLibraryEntry(e: Entry): Boolean = !noDeviceHasIt(e) && hasStreamTarget(e)

private fun hasStreamTarget(e: Entry): Boolean {
    if (e.key.isBlank()) return false
    val isP2pSource = e.sourceKind.equals("channel", ignoreCase = true) ||
        e.sourceKind.equals("watch", ignoreCase = true) ||
        // Relay catalog entries surfaced by global search are swarm announces too; treat them like a
        // channel so the settled/seeders rule applies. Magnet and indexer hits stay external candidates.
        e.sourceKind.equals("peartube-library", ignoreCase = true) ||
        e.sourceKind.equals("peartube-global", ignoreCase = true)
    if (isP2pSource && e.size <= 0L) return false
    if (e.streamUrl.isNotBlank()) return true
    if (e.sourceKind.equals("external", ignoreCase = true) ||
        e.sourceKind.equals("discover", ignoreCase = true)
    ) {
        return false
    }
    if (e.key.startsWith("ext:") || e.key.startsWith("disc:") || e.key.startsWith("seed-")) {
        return false
    }
    return e.size > 0L
}

/** True when [e] is playable as a music track (streamable and not encrypted/locked). */
fun isPlayableMusicEntry(e: Entry): Boolean = !e.locked && isStreamableLibraryEntry(e)

/** True when the library lists [e] as a song. A song that no device has right now stays listed, and a tap tries it. */
fun isListedSong(e: Entry): Boolean = !e.locked && hasStreamTarget(e)

/** What a list says about a song that is not saved here. It names no device: only a finished lookup knows of one. */
fun unsavedLabel(e: Entry): String =
    if (e.size > 0L && e.cachedBytes >= e.size) "Cached on this phone" else "Not on this phone"

/** The user asked to keep this on device and it is still downloading. */
fun isDownloading(e: Entry): Boolean = e.pinned && !e.local

/** "Downloading… 42%" for entries being downloaded to this device; the percent is held bytes over the whole file. */
fun downloadingLabel(entries: List<Entry>): String {
    val size = entries.sumOf { it.size.coerceAtLeast(0L) }
    if (size <= 0L) return "Downloading…"
    val held = entries.sumOf { it.cachedBytes.coerceIn(0L, it.size.coerceAtLeast(0L)) }
    return "Downloading… ${(held * 100L / size).coerceIn(0L, 100L)}%"
}

fun trackName(e: Entry): String {
    val musicTitle = e.music?.title?.takeIf { it.isNotBlank() }
    if (musicTitle != null) return musicTitle
    val suffix = e.id.substringAfterLast(':', "").uppercase(Locale.ROOT)
    if (suffix.isNotEmpty()) return suffix
    return e.title.ifBlank { "Track" }
}

fun trackNo(e: Entry): String {
    val s = e.season ?: return ""
    val ep = e.episode ?: return ""
    val prefix = if (s > 1) "$s-" else ""
    return "$prefix${ep.toString().padStart(2, '0')}"
}

fun plural(n: Int, singular: String, plural: String): String =
    "$n ${if (n == 1) singular else plural}"

/** Time left in words: "1 h 36 min left", "31 min left". */
fun formatTimeLeft(remainingMs: Long): String {
    val secs = max(0L, remainingMs) / 1000.0
    val m = max(1L, (secs / 60.0).roundToLong())
    val hrs = m / 60L
    val mins = m % 60L
    val parts = if (hrs > 0L) {
        if (mins > 0L) "$hrs h $mins min" else "$hrs h"
    } else {
        "$mins min"
    }
    return "$parts left"
}

/** Duration in words without "left": "1 h 40 min", "42 min". */
fun formatDurationWords(seconds: Long): String {
    val m = max(1L, (max(0L, seconds) / 60.0).roundToLong())
    val hrs = m / 60L
    val mins = m % 60L
    return if (hrs > 0L) {
        if (mins > 0L) "$hrs h $mins min" else "$hrs h"
    } else {
        "$mins min"
    }
}

fun tileFactsLine(t: LibraryTile): String {
    val n = t.items.size
    return when (t.kind) {
        LibraryKind.Series -> {
            val seasons = t.items.mapNotNull { it.season }.distinct().size
            val prefix = if (seasons > 1) "${plural(seasons, "season", "seasons")} · " else ""
            prefix + plural(n, "episode", "episodes")
        }
        LibraryKind.Album -> {
            val discs = t.items.mapNotNull { it.season }.distinct().size
            val discPart = if (discs > 1) "${plural(discs, "disc", "discs")} · " else ""
            val sizePart = if (t.totalSize > 0L) " · ${formatBytes(t.totalSize)}" else ""
            discPart + plural(n, "track", "tracks") + sizePart
        }
        LibraryKind.Movie -> {
            val e = t.items.firstOrNull()?.entry
            val second = if (n > 1) "$n versions" else e?.let { formatBytes(it.size) }.orEmpty()
            listOfNotNull("Movie", t.year, second.takeIf { it.isNotEmpty() }).joinToString(" · ")
        }
        LibraryKind.Clip -> {
            val e = t.items.firstOrNull()?.entry
            val second = if (n > 1) "$n versions" else e?.let { formatBytes(it.size) }.orEmpty()
            listOfNotNull("Video", second.takeIf { it.isNotEmpty() }).joinToString(" · ")
        }
    }
}

fun tileStateLabel(t: LibraryTile): Pair<String, Boolean> {
    if (t.items.isNotEmpty() && t.items.all { it.entry.locked }) return "Subscriber pass needed" to false
    val album = t.kind == LibraryKind.Album
    if (t.items.none { if (album) isListedSong(it.entry) else !it.entry.locked && isStreamableLibraryEntry(it.entry) }) {
        return "Unavailable" to false
    }
    if (album && t.items.all { noDeviceHasIt(it.entry) }) return "No device has it right now" to false
    if (t.items.isNotEmpty() && t.saved == t.items.size) return "Saved on device" to true
    if (t.saved > 0 || t.partial) {
        val text = when (t.kind) {
            LibraryKind.Series -> "${t.saved} saved on device"
            LibraryKind.Album -> "${t.saved} of ${t.items.size} saved"
            else -> "Partly cached"
        }
        return text to false
    }
    return (if (album) "Not on this phone" else "Streams over swarm") to false
}

/**
 * Case, width, punctuation, and Latin/Greek accents fold away.
 * Combining marks stay where the script uses them as letters (Cyrillic й/ё, Indic, Arabic).
 * Turkish dotless ı folds to i; Greek final sigma ς folds to σ.
 */
fun fold(s: String?): String {
    if (s.isNullOrEmpty()) return ""
    val normalized = Normalizer.normalize(s.lowercase(Locale.ROOT), Normalizer.Form.NFKD)
    val sb = StringBuilder(normalized.length)
    var i = 0
    while (i < normalized.length) {
        val cp = normalized.codePointAt(i)
        val count = Character.charCount(cp)
        sb.appendCodePoint(cp)
        i += count
        if (isAccentBase(cp)) {
            while (i < normalized.length) {
                val next = normalized.codePointAt(i)
                if (next in 0x0300..0x036F) {
                    i += Character.charCount(next)
                } else {
                    break
                }
            }
        }
    }
    return sb.toString()
        .replace('ı', 'i')
        .replace('ς', 'σ')
        .replace(NON_WORD_RE, " ")
        .trim()
}

private fun isAccentBase(cp: Int): Boolean =
    (cp in 'A'.code..'Z'.code) ||
        (cp in 'a'.code..'z'.code) ||
        (cp in 0x00C0..0x024F) ||
        (cp in 0x1E00..0x1EFF) ||
        (cp in 0x2C60..0x2C7F) ||
        (cp in 0xA720..0xA7FF) ||
        (cp in 0x0370..0x03FF) ||
        (cp in 0x1F00..0x1FFF)

/** Deterministic 32-bit unsigned FNV-1a with Murmur3 final avalanche, matching src/ui.js. */
fun sleeveHash(s: String): Long {
    var x = 2166136261L.toInt()
    for (i in s.indices) {
        x = (x xor s[i].code) * 16777619
    }
    x = x xor (x ushr 16)
    x *= 0x85ebca6bL.toInt()
    x = x xor (x ushr 13)
    x *= 0xc2b2ae35L.toInt()
    return (x xor (x ushr 16)).toLong() and 0xFFFFFFFFL
}

fun monogram(name: String?): String {
    val words = (name ?: "").split(MONOGRAM_SPLIT_RE).filter { it.isNotEmpty() }
    val big = words.filter { it.lowercase(Locale.ROOT) !in SMALL_WORDS }
    val source = if (big.isNotEmpty()) big else words
    val picked = StringBuilder(2)
    for (w in source) {
        val cp = w.codePointAt(0)
        if (Character.isLetterOrDigit(cp)) {
            picked.appendCodePoint(cp)
            if (picked.length >= 2) break
        }
    }
    val out = picked.toString()
    return (if (out.isEmpty()) "♪" else out).uppercase(Locale.ROOT)
}

private data class RawTile(
    val key: String,
    val kind: LibraryKind,
    val imdb: String?,
    val title: String,
    val items: MutableList<TileItem> = mutableListOf(),
)

private data class AlbumVote(
    val artist: String,
    val album: String,
    var count: Int = 0,
)

private data class AlbumGroupAcc(
    val artist: String,
    val album: String,
    val parts: MutableList<RawTile> = mutableListOf(),
)

private data class MutableTrackRow(
    var entry: Entry,
    val season: Int?,
    val episode: Int?,
    var copies: Int = 1,
    val alts: MutableList<Entry> = mutableListOf(),
)

private fun looksLikeMusic(e: Entry): Boolean =
    e.season != null ||
        e.music != null ||
        e.id.startsWith("yt:") ||
        e.id.startsWith("sc:") ||
        e.id.startsWith("album:") ||
        e.id.startsWith("mb:") ||
        e.id.startsWith("discogs:")

/** True when the library files [e] under music. */
internal fun isMusicEntry(e: Entry): Boolean = looksLikeMusic(e) && !IMDB_RE.matches(e.id)

fun buildTiles(entries: List<Entry>): List<LibraryTile> {
    val rawTiles = LinkedHashMap<String, RawTile>()
    for (e in entries) {
        if (!hasStreamTarget(e)) continue
        val m = IMDB_RE.matchEntire(e.id)
        val kind = when {
            m == null && looksLikeMusic(e) -> LibraryKind.Album
            m == null -> LibraryKind.Clip
            m.groupValues[2].isNotEmpty() -> LibraryKind.Series
            else -> LibraryKind.Movie
        }
        if (if (kind == LibraryKind.Album) e.locked else noDeviceHasIt(e)) continue
        val imdbId = m?.groupValues?.get(1)
        val key = when (kind) {
            LibraryKind.Clip -> "v:${e.id}/${e.sha256}"
            LibraryKind.Album -> "album:${e.seriesKey.ifEmpty { e.id }}"
            LibraryKind.Series -> "show:${imdbId ?: e.id}"
            LibraryKind.Movie -> "movie:${imdbId ?: e.id}"
        }
        val tile = rawTiles.getOrPut(key) {
            val cleanTitle = if (kind == LibraryKind.Movie || kind == LibraryKind.Series) {
                cleanCinemaTitle(e.title, e.baseTitle, e.year)
            } else {
                e.title.replace(TRAILING_EP_RE, "")
            }
            RawTile(
                key = key,
                kind = kind,
                imdb = imdbId,
                title = cleanTitle,
            )
        }
        val season = if (m != null) m.groupValues[2].toIntOrNull() else e.season
        val episode = if (m != null) m.groupValues[3].toIntOrNull() else e.episode
        tile.items.add(TileItem(entry = e, season = season, episode = episode))
    }

    val result = mutableListOf<LibraryTile>()
    val rawAlbums = mutableListOf<RawTile>()

    for (t in rawTiles.values) {
        if (t.kind == LibraryKind.Album) {
            rawAlbums.add(t)
            continue
        }
        val sortedItems = t.items.sortedWith(
            compareBy<TileItem>({ it.season ?: 0 }, { it.episode ?: 0 }, { -it.entry.size }),
        )
        val savedCount = sortedItems.count { isSaved(it.entry) }
        val partial = sortedItems.any { !isSaved(it.entry) && it.entry.cachedBytes > 0L }
        result.add(
            LibraryTile(
                key = t.key,
                kind = t.kind,
                imdb = t.imdb,
                title = t.title,
                keys = sortedItems.map { it.entry.key },
                items = sortedItems,
                saved = savedCount,
                partial = partial,
                seed = sleeveHash(fold(t.title)),
            ),
        )
    }

    result.addAll(mergeAlbums(rawAlbums))
    return result.sortedWith(
        compareBy<LibraryTile>(
            { (it.album.ifEmpty { it.title }).lowercase(Locale.ROOT) },
            { it.title.lowercase(Locale.ROOT) },
        ),
    )
}

private fun mergeAlbums(rawAlbums: List<RawTile>): List<LibraryTile> {
    val groups = LinkedHashMap<String, AlbumGroupAcc>()
    for (t in rawAlbums) {
        val votes = LinkedHashMap<String, AlbumVote>()
        for (item in t.items) {
            val a = item.entry.music?.artist.orEmpty()
            val prefix = "$a · "
            val name = when {
                a.isNotEmpty() && item.entry.title.startsWith(prefix) -> item.entry.title.substring(prefix.length)
                a.isNotEmpty() && item.entry.title.contains(" · ") &&
                    fold(item.entry.title.substringBefore(" · ")) == fold(a) -> item.entry.title.substringAfter(" · ")
                else -> item.entry.title
            }.ifBlank { item.entry.music?.title.orEmpty() }.ifBlank { t.title }
            val voteKey = "$a\n$name"
            val vote = votes.getOrPut(voteKey) { AlbumVote(a, name) }
            vote.count++
        }
        val top = votes.values.maxByOrNull { it.count } ?: AlbumVote("", t.title, 1)
        val id = "${fold(top.artist)}\n${fold(top.album)}"
        val group = groups.getOrPut(id) { AlbumGroupAcc(top.artist, top.album) }
        group.parts.add(t)
    }

    val merged = groups.values.map { acc ->
        val parts = acc.parts.sortedWith(compareBy<RawTile>({ -it.items.size }, { it.key }))
        val all = parts.flatMap { it.items }.sortedWith(
            compareBy<TileItem>(
                { it.season ?: 0 },
                { it.episode ?: 0 },
                { if (isSaved(it.entry)) 0 else 1 },
                { -it.entry.size },
            ),
        )
        val deduped = mutableListOf<MutableTrackRow>()
        for (item in all) {
            val prev = deduped.lastOrNull()
            if (prev != null &&
                prev.season == item.season &&
                prev.episode == item.episode &&
                fold(trackName(prev.entry)) == fold(trackName(item.entry))
            ) {
                prev.copies++
                if (noDeviceHasIt(prev.entry) && !noDeviceHasIt(item.entry)) {
                    prev.alts.add(prev.entry)
                    prev.entry = item.entry
                } else {
                    prev.alts.add(item.entry)
                }
            } else {
                deduped.add(MutableTrackRow(item.entry, item.season, item.episode))
            }
        }
        val named = LinkedHashMap<String, MutableTrackRow>()
        for (row in deduped) {
            if (!isYt(row.entry)) {
                val foldedName = fold(trackName(row.entry))
                if (!named.containsKey(foldedName)) named[foldedName] = row
            }
        }
        val rows = deduped.filter { row ->
            val twin = if (isYt(row.entry) && row.alts.none { !isYt(it) }) {
                named[fold(trackName(row.entry))]
            } else {
                null
            }
            if (twin == null) {
                true
            } else {
                if ((isSaved(row.entry) && !isSaved(twin.entry)) ||
                    (noDeviceHasIt(twin.entry) && !noDeviceHasIt(row.entry))
                ) {
                    val tmp = twin.entry
                    twin.entry = row.entry
                    row.entry = tmp
                }
                twin.copies += row.copies
                twin.alts.add(row.entry)
                twin.alts.addAll(row.alts)
                false
            }
        }.map { r ->
            TileItem(
                entry = r.entry,
                season = r.season,
                episode = r.episode,
                copies = r.copies,
                alts = r.alts.toList(),
            )
        }
        val artist = acc.artist
        val album = acc.album
        val seed = sleeveHash("${fold(artist)}\n${fold(album)}")
        LibraryTile(
            key = parts.first().key,
            kind = LibraryKind.Album,
            imdb = null,
            title = if (artist.isNotEmpty()) "$artist · $album" else album,
            artist = artist,
            album = album,
            releases = parts.count { p -> !p.items.all { isYt(it.entry) } },
            keys = parts.flatMap { p -> p.items.map { it.entry.key } },
            releaseKeys = parts.map { it.key },
            items = rows,
            saved = rows.count { isSaved(it.entry) },
            partial = rows.any { !isSaved(it.entry) && it.entry.cachedBytes > 0L },
            seed = seed,
            hue = 0,
        )
    }.toMutableList()

    // 6-slot per-artist hue wheel so up to six sibling albums never share a hue.
    val byArtist = LinkedHashMap<String, MutableList<Int>>()
    for (idx in merged.indices) {
        byArtist.getOrPut(libraryArtistKey(merged[idx].artist)) { mutableListOf() }.add(idx)
    }
    for (indices in byArtist.values) {
        val used = HashSet<Int>()
        for (idx in indices.sortedBy { merged[it].seed }) {
            val seed = merged[idx].seed
            var slot = ((seed % 360L) / 60L).toInt()
            var tries = 0
            while (tries < 6 && slot in used) {
                slot = (slot + 1) % 6
                tries++
            }
            used.add(slot)
            val hue = slot * 60 + ((seed ushr 11) % 36L).toInt()
            merged[idx] = merged[idx].copy(hue = hue)
        }
    }
    return merged
}

private const val UNKNOWN_ARTIST = "Unknown artist"
private val unknownArtistFolded = fold(UNKNOWN_ARTIST)
const val UNKNOWN_ARTIST_KEY = "unknown"

/**
 * The key the catalog groups an artist under; a blank artist and its display name, Unknown artist, share one.
 * Every artist lookup or comparison by name goes through it.
 */
fun libraryArtistKey(name: String): String =
    fold(name).let { if (it.isEmpty() || it == unknownArtistFolded) UNKNOWN_ARTIST_KEY else it }

/** Library artist names worth searching for: every artist but the untagged group. */
fun LibraryCatalog.namedArtists(): List<String> = artists.filter { it.key != UNKNOWN_ARTIST_KEY }.map { it.name }

fun buildArtists(albums: List<LibraryTile>): List<ArtistGroup> {
    val byArtist = LinkedHashMap<String, MutableList<LibraryTile>>()
    for (album in albums) {
        val artistKey = libraryArtistKey(album.artist)
        byArtist.getOrPut(artistKey) { mutableListOf() }.add(album)
    }
    return byArtist.entries.map { (key, list) ->
        val displayName = list.firstNotNullOfOrNull { it.artist.takeIf { a -> a.isNotBlank() } } ?: UNKNOWN_ARTIST
        val sortedAlbums = list.sortedBy { it.album.lowercase(Locale.ROOT) }
        val tracks = sortedAlbums.flatMap { alb -> alb.items.map { TrackRow(alb, it) } }
        ArtistGroup(
            key = key,
            name = displayName,
            albums = sortedAlbums,
            tracks = tracks,
        )
    }.sortedBy { it.name.lowercase(Locale.ROOT) }
}

class QueryMatcher(words: String) {
    private val need = fold(words).split(' ').filter { it.isNotEmpty() }

    val isEmpty: Boolean get() = need.isEmpty()

    fun matches(text: String): Boolean {
        if (need.isEmpty()) return false
        val t = fold(text)
        return need.all { w -> t.contains(w) }
    }

    fun matchesTrack(name: String, context: String): Boolean {
        if (need.isEmpty()) return false
        val n = fold(name)
        return need.any { w -> n.contains(w) } && matches("$name $context")
    }
}

fun findIn(words: String): QueryMatcher = QueryMatcher(words)

fun buildTrackRows(
    albums: List<LibraryTile>,
    filter: String = "",
    sort: TrackSort = TrackSort.LibraryOrder,
    ascending: Boolean = true,
): List<TrackRow> {
    val all = albums.flatMap { album -> album.items.map { TrackRow(album, it) } }
    val matcher = findIn(filter)
    val filtered = if (matcher.isEmpty) {
        all
    } else {
        all.filter { row ->
            matcher.matchesTrack(row.name, "${row.album.title} ${row.artist}")
        }
    }
    if (sort == TrackSort.LibraryOrder) {
        return if (ascending) filtered else filtered.reversed()
    }
    val dir = if (ascending) 1 else -1
    return filtered.sortedWith { a, b ->
        when (sort) {
            TrackSort.LibraryOrder -> 0
            TrackSort.Title -> compareStringsUnknownLast(a.name, b.name, dir)
            TrackSort.Artist -> compareStringsUnknownLast(a.artist, b.artist, dir)
                .takeIf { it != 0 } ?: compareStringsUnknownLast(a.albumName, b.albumName, 1)
            TrackSort.Album -> compareStringsUnknownLast(a.albumName, b.albumName, dir)
                .takeIf { it != 0 } ?: compareValues(a.item.season ?: 0, b.item.season ?: 0)
                .takeIf { it != 0 } ?: compareValues(a.item.episode ?: 0, b.item.episode ?: 0)
            TrackSort.Quality -> compareNullableIntsUnknownLast(a.effectiveQualityScore, b.effectiveQualityScore, dir)
                .takeIf { it != 0 } ?: compareLongsUnknownLast(a.size, b.size, -1)
            TrackSort.Size -> compareLongsUnknownLast(a.size, b.size, dir)
        }
    }
}

private fun compareStringsUnknownLast(a: String, b: String, dir: Int): Int {
    val aEmpty = a.isBlank()
    val bEmpty = b.isBlank()
    if (aEmpty && bEmpty) return 0
    if (aEmpty) return 1
    if (bEmpty) return -1
    return a.lowercase(Locale.ROOT).compareTo(b.lowercase(Locale.ROOT)) * dir
}

private fun compareLongsUnknownLast(a: Long, b: Long, dir: Int): Int {
    val aUnknown = a <= 0L
    val bUnknown = b <= 0L
    if (aUnknown && bUnknown) return 0
    if (aUnknown) return 1
    if (bUnknown) return -1
    return a.compareTo(b) * dir
}

private fun compareNullableIntsUnknownLast(a: Int?, b: Int?, dir: Int): Int {
    val aUnknown = a == null || a <= 0
    val bUnknown = b == null || b <= 0
    if (aUnknown && bUnknown) return 0
    if (aUnknown) return 1
    if (bUnknown) return -1
    return (a ?: 0).compareTo(b ?: 0) * dir
}

private val LEADING_ARTICLE_RE = Regex("^(?:the|a|an)\\s+", RegexOption.IGNORE_CASE)

fun sortTitleKey(title: String): String =
    title.trim().replace(LEADING_ARTICLE_RE, "").lowercase(Locale.ROOT)

fun indexLetter(title: String): Char {
    val key = sortTitleKey(title)
    val first = key.firstOrNull { it.isLetterOrDigit() } ?: return '#'
    return if (first.isLetter()) first.uppercaseChar() else '#'
}

data class VideoResumeInfo(
    val tile: LibraryTile,
    val entry: Entry,
    val progress: WatchProgress,
    val fraction: Float,
)

fun findStartedVideos(
    videos: List<LibraryTile>,
    history: Map<String, WatchProgress>,
): List<VideoResumeInfo> {
    val result = mutableListOf<VideoResumeInfo>()
    for (tile in videos) {
        val best = tile.items
            .mapNotNull { item ->
                val p = history[item.entry.key] ?: return@mapNotNull null
                if (!p.partial) return@mapNotNull null
                val pct = if (p.durationMs > 0L) p.positionMs.toFloat() / p.durationMs else 0f
                if (p.durationMs > 0L && (pct < 0.01f || pct > 0.96f)) return@mapNotNull null
                VideoResumeInfo(tile = tile, entry = item.entry, progress = p, fraction = pct)
            }
            .maxByOrNull { it.progress.updatedAt } ?: continue
        result.add(best)
    }
    return result.sortedByDescending { it.progress.updatedAt }
}

fun nextEpisodeForSeries(
    tile: LibraryTile,
    history: Map<String, WatchProgress>,
): Entry? {
    val episodes = tile.items.map { it.entry }.distinctBy { it.id }
    if (episodes.isEmpty()) return null
    val latest = episodes
        .mapNotNull { e -> history[e.key]?.let { e to it } }
        .maxByOrNull { it.second.updatedAt }
    val resume = latest?.takeIf { it.second.partial }?.first
        ?: latest?.let { pair -> episodes.getOrNull(episodes.indexOf(pair.first) + 1) }
    return resume ?: episodes.firstOrNull()
}

fun primaryEntryForVideo(
    tile: LibraryTile,
    history: Map<String, WatchProgress>,
): Entry? = if (tile.kind == LibraryKind.Series) {
    nextEpisodeForSeries(tile, history)
} else {
    tile.items.firstOrNull()?.entry
}

fun pickSurpriseVideo(
    videos: List<LibraryTile>,
    history: Map<String, WatchProgress>,
    excludeKey: String? = null,
    random: Random = Random.Default,
): LibraryTile? {
    if (videos.isEmpty()) return null
    fun isUnwatched(t: LibraryTile): Boolean = t.items.none { history.containsKey(it.entry.key) }
    val candidates = videos.filter { it.key != excludeKey }
    val pool = candidates.filter { (it.allSaved || it.saved > 0) && isUnwatched(it) }.ifEmpty {
        candidates.filter { isUnwatched(it) }
    }.ifEmpty {
        candidates.filter { it.allSaved || it.saved > 0 }
    }.ifEmpty {
        candidates
    }.ifEmpty {
        videos
    }
    return pool[random.nextInt(pool.size)]
}

fun TrackRow.toTrackItem(): TrackItem = TrackItem(
    entry = entry,
    title = name,
    artist = artist,
    album = albumName,
    albumKey = album.key,
    hue = album.hue,
    seed = album.seed,
    trackNo = number,
    disc = item.season,
    track = item.episode,
)

fun LibraryTile.toTrackItems(): List<TrackItem> = items.map { item ->
    TrackRow(this, item).toTrackItem()
}
