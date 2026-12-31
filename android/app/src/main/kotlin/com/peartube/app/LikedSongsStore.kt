package com.peartube.app

import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

private val SONG_FEAT_PAREN_RE = Regex("\\s*[\\(\\[]\\s*(?:feat\\.?|ft\\.?|featuring)\\b[^\\)\\]]*[\\)\\]]", RegexOption.IGNORE_CASE)
private val SONG_FEAT_TAIL_RE = Regex("\\s+(?:feat\\.?|ft\\.?|featuring)\\b.*$", RegexOption.IGNORE_CASE)

private fun normalizeCanonicalTitle(title: String): String {
    val stripped = title
        .replace(SONG_FEAT_PAREN_RE, "")
        .replace(SONG_FEAT_TAIL_RE, "")
        .trim()
    return fold(stripped.ifEmpty { title })
}

/**
 * Canonical cross-source song identity so starring a streamed song stays starred once a local or
 * swarm copy is added to the library, and vice versa. Strips featuring credits so YouTube Music
 * and album/library metadata unify cleanly.
 */
fun canonicalSongId(
    title: String,
    artist: String,
    entryKey: String = "",
    externalVideoId: String = "",
): String {
    val normArtist = fold(artist)
    val normTitle = normalizeCanonicalTitle(title)
    if (normArtist.isNotEmpty() && normTitle.isNotEmpty()) {
        return "sig:$normArtist|$normTitle"
    }
    val cleanVid = externalVideoId.trim()
    if (cleanVid.isNotEmpty()) return "vid:$cleanVid"
    val cleanKey = entryKey.trim()
    if (cleanKey.isNotEmpty()) return "key:$cleanKey"
    return if (normTitle.isNotEmpty()) "title:$normTitle" else ""
}

data class SavedSongRecord(
    val id: String,
    val title: String,
    val artist: String,
    val album: String = "",
    val albumKey: String = "",
    val entryKey: String = "",
    val artUrl: String = "",
    val albumBrowseId: String = "",
    val externalVideoId: String = "",
    val externalStreamSource: String? = null,
    val hue: Int = 0,
    val seed: Long = 0L,
    val timestampMs: Long = 0L,
    val playCount: Int = 1,
) {
    val monogramText: String get() = monogram(album.ifBlank { title })

    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("title", title)
        .put("artist", artist)
        .put("album", album)
        .put("albumKey", albumKey)
        .put("entryKey", entryKey)
        .put("artUrl", artUrl)
        .put("albumBrowseId", albumBrowseId)
        .put("externalVideoId", externalVideoId)
        .apply {
            externalStreamSource?.takeIf { it.isNotBlank() }?.let { put("externalStreamSource", it) }
        }
        .put("hue", hue)
        .put("seed", seed)
        .put("timestampMs", timestampMs)
        .put("playCount", playCount)

    /**
     * Resolves to the highest-priority library copy when present in [catalog], falling back to a
     * streamable [TrackItem] that [MusicPlayerController] resolves on demand.
     */
    fun toPlayableTrackItem(catalog: LibraryCatalog): TrackItem {
        val playableTracks = catalog.allTracks.filter { isPlayableMusicEntry(it.entry) }
        val byKey = entryKey.takeIf { it.isNotBlank() }?.let { key ->
            playableTracks.firstOrNull { it.item.matches(key) }
        }
        val bySig = if (byKey == null && artist.isNotBlank() && title.isNotBlank()) {
            val targetArtist = fold(artist)
            val targetTitle = fold(title)
            playableTracks
                .filter { fold(it.artist) == targetArtist && fold(it.name) == targetTitle }
                .sortedWith(
                    compareByDescending<TrackRow> { isSaved(it.entry) }
                        .thenBy { isYt(it.entry) || isSc(it.entry) },
                )
                .firstOrNull()
        } else {
            null
        }
        val isLibraryRecord = entryKey.isNotBlank() &&
            !entryKey.startsWith("ext:", ignoreCase = true) &&
            !entryKey.startsWith("discover:", ignoreCase = true) &&
            externalVideoId.isBlank() &&
            externalStreamSource.isNullOrBlank()
        // A song with no other source stays the library's own, so that Shuffle knows when no device has it.
        val localMatch = byKey ?: bySig ?: if (isLibraryRecord) {
            catalog.allTracks.firstOrNull { isListedSong(it.entry) && it.item.matches(entryKey) }
        } else {
            null
        }
        if (localMatch != null) {
            return localMatch.toTrackItem().let { item ->
                if (item.artUrl.isBlank() && artUrl.isNotBlank()) item.copy(artUrl = artUrl) else item
            }
        }
        val resolvedKey = when {
            externalVideoId.isNotBlank() -> "ext:ytm:$externalVideoId"
            entryKey.isNotBlank() -> entryKey
            else -> "ext:saved:${id.hashCode().toUInt()}"
        }
        val resolvedSeed = if (seed != 0L) seed else sleeveHash("$artist|$album|$title|$id")
        val resolvedHue = if (seed != 0L) hue else (((resolvedSeed % 360L).toInt()) + 360) % 360
        // Preserve library-backed tracks when catalog hasn't hydrated yet instead of misrouting them
        // to an external YouTube search.
        val entry = Entry(
            key = resolvedKey,
            id = if (isLibraryRecord) "" else resolvedKey,
            title = if (isLibraryRecord && album.isNotBlank()) album else title,
            size = 0L,
            sha256 = "",
            local = false,
            streamUrl = "",
            music = MusicMeta(
                title = title.takeIf { it.isNotBlank() },
                artist = artist.takeIf { it.isNotBlank() },
            ),
        )
        return TrackItem(
            entry = entry,
            title = title,
            artist = artist,
            album = album,
            albumKey = albumKey,
            hue = resolvedHue,
            seed = resolvedSeed,
            artUrl = artUrl,
            albumBrowseId = albumBrowseId,
            externalStreamSource = if (isLibraryRecord) null else (externalStreamSource?.ifBlank { null } ?: "Streaming"),
            externalSaveUrl = externalVideoId.takeIf { it.isNotBlank() }?.let { "https://www.youtube.com/watch?v=$it" },
            externalSaveKind = if (isLibraryRecord) null else "youtube",
            externalVideoId = externalVideoId,
        )
    }

    companion object {
        fun fromJson(json: JSONObject): SavedSongRecord? {
            val title = json.optString("title").trim()
            val artist = json.optString("artist").trim()
            val entryKey = json.optString("entryKey").trim()
            val videoId = json.optString("externalVideoId").trim()
            val rawId = json.optString("id").trim()
            val id = rawId.ifBlank { canonicalSongId(title, artist, entryKey, videoId) }
            if (id.isBlank() || title.isBlank()) return null
            val album = json.optString("album").trim()
            val seed = json.optLong("seed", 0L).let { if (it != 0L) it else sleeveHash("$artist|$album|$title|$id") }
            val hue = json.optInt("hue", (((seed % 360L).toInt()) + 360) % 360)
            return SavedSongRecord(
                id = id,
                title = title,
                artist = artist,
                album = album,
                albumKey = json.optString("albumKey").trim(),
                entryKey = entryKey,
                artUrl = json.optString("artUrl").trim(),
                albumBrowseId = json.optString("albumBrowseId").trim(),
                externalVideoId = videoId,
                externalStreamSource = if (json.isNull("externalStreamSource")) {
                    null
                } else {
                    json.optString("externalStreamSource").trim().takeIf { it.isNotEmpty() }
                },
                hue = hue,
                seed = seed,
                timestampMs = json.optLong("timestampMs", 0L),
                playCount = json.optInt("playCount", 1).coerceAtLeast(1),
            )
        }

        fun fromTrackItem(track: TrackItem, nowMs: Long = System.currentTimeMillis()): SavedSongRecord? {
            val id = canonicalSongId(
                title = track.title,
                artist = track.artist,
                entryKey = track.key,
                externalVideoId = track.externalVideoId,
            )
            if (id.isBlank() || track.title.isBlank()) return null
            return SavedSongRecord(
                id = id,
                title = track.title.trim(),
                artist = track.artist.trim(),
                album = track.album.trim(),
                albumKey = track.albumKey.trim(),
                entryKey = if (track.isExternalStream) "" else track.key.trim(),
                artUrl = track.artUrl.trim(),
                albumBrowseId = track.albumBrowseId.trim(),
                externalVideoId = track.externalVideoId.trim(),
                externalStreamSource = track.externalStreamSource,
                hue = track.hue,
                seed = track.seed,
                timestampMs = nowMs,
            )
        }

        fun fromTrackRow(row: TrackRow, nowMs: Long = System.currentTimeMillis()): SavedSongRecord? {
            val id = canonicalSongId(
                title = row.name,
                artist = row.artist,
                entryKey = row.entry.key,
            )
            if (id.isBlank() || row.name.isBlank()) return null
            val cachedArt = ExternalDiscoveryApi.cachedAlbumArtUrl(row.artist, row.albumName).orEmpty()
            return SavedSongRecord(
                id = id,
                title = row.name.trim(),
                artist = row.artist.trim(),
                album = row.albumName.trim(),
                albumKey = row.album.key,
                entryKey = row.entry.key,
                artUrl = cachedArt,
                hue = row.album.hue,
                seed = row.album.seed,
                timestampMs = nowMs,
            )
        }

        fun fromYtmSong(song: YtmSongItem, fallbackArtist: String = "", nowMs: Long = System.currentTimeMillis()): SavedSongRecord? {
            val artist = song.artist.ifBlank { fallbackArtist }.trim()
            val id = canonicalSongId(
                title = song.title,
                artist = artist,
                externalVideoId = song.videoId,
            )
            if (id.isBlank() || song.title.isBlank()) return null
            val seed = sleeveHash("$artist|${song.album}|${song.title}|${song.videoId}")
            val hue = (((seed % 360L).toInt()) + 360) % 360
            return SavedSongRecord(
                id = id,
                title = song.title.trim(),
                artist = artist,
                album = song.album.trim(),
                artUrl = song.artUrl.trim(),
                albumBrowseId = song.albumBrowseId.trim(),
                externalVideoId = song.videoId.trim(),
                externalStreamSource = "Streaming",
                hue = hue,
                seed = seed,
                timestampMs = nowMs,
            )
        }

        fun fromSuggestedSong(song: SuggestedSong, nowMs: Long = System.currentTimeMillis()): SavedSongRecord? {
            val id = canonicalSongId(
                title = song.title,
                artist = song.artist,
                entryKey = "discover:${song.id}",
            )
            if (id.isBlank() || song.title.isBlank()) return null
            val seed = sleeveHash("${song.artist}|${song.album}|${song.title}|${song.id}")
            val hue = (((seed % 360L).toInt()) + 360) % 360
            return SavedSongRecord(
                id = id,
                title = song.title.trim(),
                artist = song.artist.trim(),
                album = song.album.trim(),
                artUrl = song.artUrl.trim(),
                externalStreamSource = "Discover",
                hue = hue,
                seed = seed,
                timestampMs = nowMs,
            )
        }
    }
}

/** Pure immutable operations on liked songs and recent plays, shared by UI and unit tests. */
object SongCollectionReducer {
    fun toggleLiked(
        current: List<SavedSongRecord>,
        record: SavedSongRecord,
        nowMs: Long = System.currentTimeMillis(),
    ): Pair<List<SavedSongRecord>, Boolean> {
        val existingIdx = current.indexOfFirst { it.id == record.id }
        return if (existingIdx >= 0) {
            current.filterNot { it.id == record.id } to false
        } else {
            (listOf(record.copy(timestampMs = nowMs)) + current) to true
        }
    }

    /** Likes every record not yet liked, or unlikes them all; returns [current] itself when nothing changes. */
    fun setLiked(
        current: List<SavedSongRecord>,
        records: List<SavedSongRecord>,
        liked: Boolean,
        catalog: LibraryCatalog,
        nowMs: Long = System.currentTimeMillis(),
    ): List<SavedSongRecord> {
        if (!liked) {
            val ids = catalog.likedIds(records)
            val kept = current.filterNot { it.id in ids }
            return if (kept.size == current.size) current else kept
        }
        val have = catalog.likedIds(current)
        val added = records.mapNotNull { if (catalog.addLikeId(have, it.id)) it.copy(timestampMs = nowMs) else null }
        return if (added.isEmpty()) current else added + current
    }

    fun restoreLiked(
        current: List<SavedSongRecord>,
        record: SavedSongRecord,
    ): List<SavedSongRecord> {
        if (current.any { it.id == record.id }) return current
        return (listOf(record) + current).sortedByDescending { it.timestampMs }
    }

    fun recordRecent(
        current: List<SavedSongRecord>,
        record: SavedSongRecord,
        nowMs: Long = System.currentTimeMillis(),
        maxItems: Int = 36,
    ): List<SavedSongRecord> {
        val prev = current.firstOrNull { it.id == record.id }
        val merged = record.copy(
            artUrl = record.artUrl.ifBlank { prev?.artUrl.orEmpty() },
            album = record.album.ifBlank { prev?.album.orEmpty() },
            albumKey = record.albumKey.ifBlank { prev?.albumKey.orEmpty() },
            entryKey = record.entryKey.ifBlank { prev?.entryKey.orEmpty() },
            externalVideoId = record.externalVideoId.ifBlank { prev?.externalVideoId.orEmpty() },
            albumBrowseId = record.albumBrowseId.ifBlank { prev?.albumBrowseId.orEmpty() },
            timestampMs = nowMs,
            playCount = (prev?.playCount ?: 0) + 1,
        )
        return (listOf(merged) + current.filterNot { it.id == record.id }).take(maxItems)
    }

    fun encode(items: List<SavedSongRecord>): String {
        val arr = JSONArray()
        items.forEach { arr.put(it.toJson()) }
        return JSONObject().put("version", 1).put("items", arr).toString()
    }

    fun decode(raw: String): List<SavedSongRecord> = runCatching {
        val obj = JSONObject(raw)
        val arr = obj.optJSONArray("items") ?: return emptyList()
        val seen = HashSet<String>(arr.length())
        buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i)?.let(SavedSongRecord::fromJson) ?: continue
                if (seen.add(item.id)) add(item)
            }
        }
    }.getOrDefault(emptyList())
}

/** Atomic JSON file store for liked songs or recent listening history. */
class SongCollectionFileStore(private val file: File) {
    private val atomic = AtomicFile(file)

    fun load(): List<SavedSongRecord> = runCatching {
        if (!file.exists()) return emptyList()
        val text = atomic.openRead().bufferedReader().use { it.readText() }
        SongCollectionReducer.decode(text)
    }.getOrDefault(emptyList())

    fun save(items: List<SavedSongRecord>) {
        var stream: FileOutputStream? = null
        try {
            file.parentFile?.mkdirs()
            stream = atomic.startWrite()
            stream.write(SongCollectionReducer.encode(items).toByteArray(Charsets.UTF_8))
            atomic.finishWrite(stream)
        } catch (_: Exception) {
            stream?.let(atomic::failWrite)
        }
    }
}

/** YouTube Music songs kept per followed artist; a library artist's own songs are not capped. */
const val BACKFILLED_ARTIST_SONG_LIMIT = 300

/** Where a follow's songs come from: the library's own tracks, or YouTube Music (files without a source). */
enum class FollowSource(val id: String) { Library("library"), External("external") }

/** A followed/favorited artist with a cached snapshot of their songs for instant Liked Songs blending. */
data class FavoriteArtistRecord(
    val browseId: String = "",
    val name: String,
    val artUrl: String = "",
    val subscribers: String = "",
    val favoritedAtMs: Long = 0L,
    val songs: List<SavedSongRecord> = emptyList(),
    val source: FollowSource = FollowSource.External,
) {
    val stableKey: String
        get() = when (source) {
            FollowSource.Library -> "library:${libraryArtistKey(name)}"
            FollowSource.External -> if (browseId.isBlank()) "name:${fold(name)}" else "external:${browseId.trim()}"
        }

    fun toJson(): JSONObject = JSONObject()
        .put("browseId", browseId)
        .put("name", name)
        .put("artUrl", artUrl)
        .put("subscribers", subscribers)
        .put("favoritedAtMs", favoritedAtMs)
        .put("source", source.id)
        .put(
            "songs",
            JSONArray().apply {
                songs.forEach { put(it.toJson()) }
            },
        )

    companion object {
        fun fromJson(json: JSONObject): FavoriteArtistRecord? {
            val name = json.optString("name").trim()
            if (name.isEmpty()) return null
            val songsArr = json.optJSONArray("songs")
            val parsedSongs = buildList {
                if (songsArr != null) {
                    val seen = HashSet<String>(songsArr.length())
                    for (i in 0 until songsArr.length()) {
                        val s = songsArr.optJSONObject(i)?.let(SavedSongRecord::fromJson) ?: continue
                        if (seen.add(s.id)) add(s)
                    }
                }
            }
            return FavoriteArtistRecord(
                browseId = json.optString("browseId").trim(),
                name = name,
                artUrl = json.optString("artUrl").trim(),
                subscribers = json.optString("subscribers").trim(),
                favoritedAtMs = json.optLong("favoritedAtMs", 0L),
                songs = parsedSongs,
                source = if (json.optString("source") == FollowSource.Library.id) FollowSource.Library else FollowSource.External,
            )
        }
    }
}

/** Pure immutable operations on followed/favorite artists and Liked Songs blending. */
object FavoriteArtistReducer {
    // A name-only Quick Pick may gain a browse ID later. Never guess between namesakes.
    private fun find(
        current: List<FavoriteArtistRecord>,
        browseId: String,
        name: String,
        source: FollowSource,
    ): FavoriteArtistRecord? {
        if (source == FollowSource.Library) {
            val key = libraryArtistKey(name)
            return current.firstOrNull { it.source == source && libraryArtistKey(it.name) == key }
        }
        val id = browseId.trim()
        if (id.isNotEmpty()) {
            current.firstOrNull { it.source == source && it.browseId.trim() == id }?.let { return it }
        }
        val key = fold(name)
        if (key.isEmpty()) return null
        current.firstOrNull {
            it.source == source && it.browseId.isBlank() && fold(it.name) == key
        }?.let { return it }
        if (id.isNotEmpty()) return null
        return current.singleOrNull { it.source == source && fold(it.name) == key }
    }

    fun isFavorited(
        current: List<FavoriteArtistRecord>,
        browseId: String,
        name: String,
        source: FollowSource = FollowSource.External,
    ): Boolean = find(current, browseId, name, source) != null

    fun toggleFavorite(
        current: List<FavoriteArtistRecord>,
        record: FavoriteArtistRecord,
        nowMs: Long = System.currentTimeMillis(),
    ): Pair<List<FavoriteArtistRecord>, Boolean> {
        val existing = find(current, record.browseId, record.name, record.source)
        return if (existing != null) {
            current.filterNot { it === existing } to false
        } else {
            val clean = record.copy(favoritedAtMs = nowMs)
            (listOf(clean) + current) to true
        }
    }

    fun updateArtistMetadata(
        current: List<FavoriteArtistRecord>,
        browseId: String,
        name: String,
        songs: List<SavedSongRecord>,
        artUrl: String = "",
        subscribers: String = "",
    ): List<FavoriteArtistRecord> {
        val target = find(current, browseId, name, FollowSource.External) ?: return current
        return current.map { existing ->
            if (existing !== target) {
                existing
            } else {
                existing.copy(
                    browseId = existing.browseId.ifBlank { browseId.trim() },
                    artUrl = artUrl.trim().ifBlank { existing.artUrl },
                    subscribers = subscribers.trim().ifBlank { existing.subscribers },
                    songs = if (songs.isNotEmpty()) songs.distinctBy { it.id }.take(BACKFILLED_ARTIST_SONG_LIMIT) else existing.songs,
                )
            }
        }
    }

    fun mergeLikedWithFollowedArtists(
        likedSongs: List<SavedSongRecord>,
        favoriteArtists: List<FavoriteArtistRecord>,
        includeFollowed: Boolean,
        catalog: LibraryCatalog = LibraryCatalog.Empty,
    ): List<SavedSongRecord> {
        if (!includeFollowed || favoriteArtists.isEmpty()) return catalog.distinctSongs(likedSongs)
        val seen = HashSet<String>(likedSongs.size + favoriteArtists.sumOf { it.songs.size })
        val merged = ArrayList<SavedSongRecord>(likedSongs.size + 32)
        for (s in likedSongs) {
            if (catalog.addLikeId(seen, s.id)) merged.add(s)
        }
        for (artist in favoriteArtists) {
            for (s in artist.songs) {
                if (catalog.addLikeId(seen, s.id)) merged.add(s)
            }
        }
        return merged
    }

    fun encode(items: List<FavoriteArtistRecord>): String {
        val arr = JSONArray()
        items.forEach { arr.put(it.toJson()) }
        return JSONObject().put("version", 1).put("artists", arr).toString()
    }

    fun decode(raw: String): List<FavoriteArtistRecord> = runCatching {
        val obj = JSONObject(raw)
        val arr = obj.optJSONArray("artists") ?: return emptyList()
        val out = ArrayList<FavoriteArtistRecord>(arr.length())
        val seen = HashSet<String>()
        for (i in 0 until arr.length()) {
            val rec = arr.optJSONObject(i)?.let(FavoriteArtistRecord::fromJson) ?: continue
            // A name-only row must not hide either of two distinct browse IDs on reload.
            if (seen.add(rec.stableKey)) out.add(rec)
        }
        out
    }.getOrDefault(emptyList())
}

/** Atomic JSON file store for followed/favorite artists. */
class FavoriteArtistFileStore(private val file: File) {
    private val atomic = AtomicFile(file)

    fun load(): List<FavoriteArtistRecord> = runCatching {
        if (!file.exists()) return emptyList()
        val text = atomic.openRead().bufferedReader().use { it.readText() }
        FavoriteArtistReducer.decode(text)
    }.getOrDefault(emptyList())

    fun save(items: List<FavoriteArtistRecord>) {
        var stream: FileOutputStream? = null
        try {
            file.parentFile?.mkdirs()
            stream = atomic.startWrite()
            stream.write(FavoriteArtistReducer.encode(items).toByteArray(Charsets.UTF_8))
            atomic.finishWrite(stream)
        } catch (_: Exception) {
            stream?.let(atomic::failWrite)
        }
    }
}
