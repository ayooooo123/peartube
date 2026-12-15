package com.peartube.app

import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

private fun normalizeCanonicalTitle(title: String): String =
    TrackIdentityMatcher.normalizePunctTitle(title)

/**
 * Canonical cross-source song identity so starring a streamed song stays starred once a local or
 * swarm copy is added to the library, and vice versa. Preserves recording-distinguishing
 * punctuation (e.g. "In the Flesh?" vs "In the Flesh") while unifying whitespace and casing.
 */
fun canonicalSongId(
    title: String,
    artist: String,
    entryKey: String = "",
    externalVideoId: String = "",
): String {
    val canonical = TrackIdentityMatcher.canonicalRecordingKey(artist, title)
    if (canonical != null) {
        val (artistKey, normTitle) = canonical
        return "sig:v3:${artistKey.length}:$artistKey|${normTitle.length}:$normTitle"
    }
    val normTitle = normalizeCanonicalTitle(title)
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
    val durationSecs: Int = 0,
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
            if (durationSecs > 0) put("durationSecs", durationSecs)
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
        val rawKeyMatch = entryKey.takeIf { it.isNotBlank() }
            ?.let { catalog.trackByEntryKey(it) }
            ?.takeIf { isPlayableMusicEntry(it.entry) }
        val rejectedKeyMatch = rawKeyMatch != null &&
            (artist.isNotBlank() || title.isNotBlank()) &&
            TrackIdentityMatcher.evaluateMatch(
                targetArtist = artist,
                targetTitle = title,
                candArtist = rawKeyMatch.artist,
                candTitle = rawKeyMatch.name,
            ) != true
        val byKey = if (rejectedKeyMatch) null else rawKeyMatch
        val bySig = if (byKey == null && artist.isNotBlank() && title.isNotBlank()) {
            catalog.candidateTracksForTitle(title, artist)
                .filter {
                    isPlayableMusicEntry(it.entry) && TrackIdentityMatcher.evaluateMatch(
                        targetArtist = artist,
                        targetTitle = title,
                        candArtist = it.artist,
                        candTitle = it.name,
                    ) == true
                }
                .sortedWith(
                    compareByDescending<TrackRow> { isSaved(it.entry) }
                        .thenBy { isYt(it.entry) || isSc(it.entry) },
                )
                .firstOrNull()
        } else {
            null
        }
        val localMatch = byKey ?: bySig
        if (localMatch != null) {
            return localMatch.toTrackItem(expectedDurationSec = durationSecs.coerceAtLeast(0)).let { item ->
                if (item.artUrl.isBlank() && artUrl.isNotBlank()) item.copy(artUrl = artUrl) else item
            }
        }
        val safeEntryKey = if (rejectedKeyMatch) "" else entryKey
        val resolvedKey = when {
            externalVideoId.isNotBlank() -> "ext:ytm:$externalVideoId"
            safeEntryKey.isNotBlank() -> safeEntryKey
            else -> "ext:saved:${id.hashCode().toUInt()}"
        }
        val resolvedSeed = if (seed != 0L) seed else sleeveHash("$artist|$album|$title|$id")
        val resolvedHue = if (seed != 0L) hue else (((resolvedSeed % 360L).toInt()) + 360) % 360
        // Preserve library-backed tracks when catalog hasn't hydrated yet instead of misrouting them
        // to an external YouTube search, but never reuse a library key that failed identity checks.
        val isLibraryRecord = safeEntryKey.isNotBlank() &&
            !safeEntryKey.startsWith("ext:", ignoreCase = true) &&
            !safeEntryKey.startsWith("discover:", ignoreCase = true) &&
            externalVideoId.isBlank() &&
            externalStreamSource.isNullOrBlank()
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
            expectedDurationSec = durationSecs.coerceAtLeast(0),
        )
    }

    companion object {
        fun fromJson(json: JSONObject): SavedSongRecord? {
            val title = json.optString("title").trim()
            val artist = json.optString("artist").trim()
            val entryKey = json.optString("entryKey").trim()
            val videoId = json.optString("externalVideoId").trim()
            val rawId = json.optString("id").trim()
            val computedId = canonicalSongId(title, artist, entryKey, videoId)
            // Migrate legacy `sig:` / `sig:v2:` IDs to `sig:v3:` recording-normalized IDs on load
            // so upgrades unify equivalent featured-credit forms without merging solo/featured or punctuation variants.
            val isLegacySig = rawId.startsWith("sig:") && !rawId.startsWith("sig:v3:")
            val id = if (rawId.isBlank() || (isLegacySig && computedId.startsWith("sig:v3:"))) {
                computedId
            } else {
                rawId
            }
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
                durationSecs = json.optInt("durationSecs", 0).coerceAtLeast(0),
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
                durationSecs = track.expectedDurationSec.coerceAtLeast(0),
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
                durationSecs = song.durationSecs.coerceAtLeast(0),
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
                durationSecs = song.durationSecs.coerceAtLeast(0),
            )
        }
    }
}

/** Pure immutable operations on liked songs and recent plays, shared by UI and unit tests. */
object SongCollectionReducer {
    fun matchesRecord(
        existing: SavedSongRecord,
        id: String,
        title: String,
        artist: String,
    ): Boolean {
        val exactId = id.isNotBlank() && (
            existing.id == id ||
                existing.id.startsWith("$id#") ||
                id.startsWith("${existing.id}#")
            )
        if (exactId) {
            if ((artist.isBlank() && title.isBlank()) || (existing.artist.isBlank() && existing.title.isBlank())) {
                return true
            }
            return TrackIdentityMatcher.evaluateMatch(
                targetArtist = artist,
                targetTitle = title,
                candArtist = existing.artist,
                candTitle = existing.title,
            ) == true
        }
        if (artist.isNotBlank() && title.isNotBlank() && existing.artist.isNotBlank() && existing.title.isNotBlank()) {
            return TrackIdentityMatcher.evaluateMatch(
                targetArtist = artist,
                targetTitle = title,
                candArtist = existing.artist,
                candTitle = existing.title,
            ) == true
        }
        return false
    }

    fun isLiked(
        likedSongs: List<SavedSongRecord>,
        title: String,
        artist: String,
        entryKey: String = "",
        externalVideoId: String = "",
    ): Boolean {
        val id = canonicalSongId(title, artist, entryKey, externalVideoId)
        if (id.isBlank()) return false
        return likedSongs.any { matchesRecord(it, id, title, artist) }
    }

    fun toggleLiked(
        current: List<SavedSongRecord>,
        record: SavedSongRecord,
        nowMs: Long = System.currentTimeMillis(),
    ): Pair<List<SavedSongRecord>, Boolean> {
        val exactIdx = current.indexOfFirst { it.id == record.id }
        val existingIdx = if (exactIdx >= 0) {
            exactIdx
        } else {
            current.indexOfFirst { matchesRecord(it, record.id, record.title, record.artist) }
        }
        return if (existingIdx >= 0) {
            val targetId = current[existingIdx].id
            current.filterNot { it.id == targetId } to false
        } else {
            (listOf(record.copy(timestampMs = nowMs)) + current) to true
        }
    }

    fun restoreLiked(
        current: List<SavedSongRecord>,
        record: SavedSongRecord,
    ): List<SavedSongRecord> {
        if (current.any { it.id == record.id || matchesRecord(it, record.id, record.title, record.artist) }) {
            return current
        }
        return (listOf(record) + current).sortedByDescending { it.timestampMs }
    }

    fun recordRecent(
        current: List<SavedSongRecord>,
        record: SavedSongRecord,
        nowMs: Long = System.currentTimeMillis(),
        maxItems: Int = 36,
    ): List<SavedSongRecord> {
        val exactIdx = current.indexOfFirst { existing ->
            val idFamilyMatches = existing.id == record.id || existing.id.startsWith("${record.id}#")
            idFamilyMatches && matchesRecord(existing, record.id, record.title, record.artist)
        }
        val matchingIdx = if (exactIdx >= 0) {
            exactIdx
        } else {
            current.indexOfFirst { existing -> matchesRecord(existing, record.id, record.title, record.artist) }
        }
        val inheritPrev = if (matchingIdx >= 0) current[matchingIdx] else null
        val resolvedId = when {
            inheritPrev != null -> inheritPrev.id
            current.any { it.id == record.id } -> {
                val disambig = sleeveHash("${record.artist}|${record.title}|${record.externalVideoId}").toUInt()
                "${record.id}#$disambig"
            }
            else -> record.id
        }
        val merged = record.copy(
            id = resolvedId,
            artUrl = record.artUrl.ifBlank { inheritPrev?.artUrl.orEmpty() },
            album = record.album.ifBlank { inheritPrev?.album.orEmpty() },
            albumKey = record.albumKey.ifBlank { inheritPrev?.albumKey.orEmpty() },
            entryKey = record.entryKey.ifBlank { inheritPrev?.entryKey.orEmpty() },
            externalVideoId = record.externalVideoId.ifBlank { inheritPrev?.externalVideoId.orEmpty() },
            albumBrowseId = record.albumBrowseId.ifBlank { inheritPrev?.albumBrowseId.orEmpty() },
            timestampMs = nowMs,
            playCount = (inheritPrev?.playCount ?: 0) + 1,
            durationSecs = if (record.durationSecs > 0) record.durationSecs else (inheritPrev?.durationSecs ?: 0),
        )
        val remaining = current.filterNot { it.id == resolvedId }
        return (listOf(merged) + remaining).take(maxItems)
    }

    /**
     * Updates an already-recorded recent play in place when mid-playback metadata enrichment
     * refines the track's identity (e.g. `vid:<id>` -> `sig:v2:...`) without counting one play twice.
     */
    fun updateRecentMetadata(
        current: List<SavedSongRecord>,
        previousId: String,
        updated: SavedSongRecord,
        nowMs: Long = System.currentTimeMillis(),
        maxItems: Int = 36,
    ): Pair<List<SavedSongRecord>, String> {
        val prevEntry = current.firstOrNull { it.id == previousId }
            ?: return recordRecent(current, updated, nowMs = nowMs, maxItems = maxItems).let { list ->
                list to (list.firstOrNull()?.id ?: updated.id)
            }
        val withoutPrev = current.filterNot { it.id == previousId }
        val exactTargetIdx = withoutPrev.indexOfFirst { existing ->
            val idFamilyMatches = existing.id == updated.id || existing.id.startsWith("${updated.id}#")
            idFamilyMatches && matchesRecord(existing, updated.id, updated.title, updated.artist)
        }
        val existingMatchIdx = if (exactTargetIdx >= 0) {
            exactTargetIdx
        } else {
            withoutPrev.indexOfFirst { existing -> matchesRecord(existing, updated.id, updated.title, updated.artist) }
        }
        val existingTarget = if (existingMatchIdx >= 0) withoutPrev[existingMatchIdx] else null
        val resolvedId = when {
            existingTarget != null -> existingTarget.id
            withoutPrev.any { it.id == updated.id } -> {
                val disambig = sleeveHash("${updated.artist}|${updated.title}|${updated.externalVideoId}").toUInt()
                "${updated.id}#$disambig"
            }
            else -> updated.id
        }
        val merged = updated.copy(
            id = resolvedId,
            artUrl = updated.artUrl.ifBlank { existingTarget?.artUrl.orEmpty() }.ifBlank { prevEntry.artUrl },
            album = updated.album.ifBlank { existingTarget?.album.orEmpty() }.ifBlank { prevEntry.album },
            albumKey = updated.albumKey.ifBlank { existingTarget?.albumKey.orEmpty() }.ifBlank { prevEntry.albumKey },
            entryKey = updated.entryKey.ifBlank { existingTarget?.entryKey.orEmpty() }.ifBlank { prevEntry.entryKey },
            externalVideoId = updated.externalVideoId.ifBlank { existingTarget?.externalVideoId.orEmpty() }.ifBlank { prevEntry.externalVideoId },
            albumBrowseId = updated.albumBrowseId.ifBlank { existingTarget?.albumBrowseId.orEmpty() }.ifBlank { prevEntry.albumBrowseId },
            timestampMs = maxOf(prevEntry.timestampMs, nowMs),
            playCount = (existingTarget?.playCount ?: 0) + prevEntry.playCount.coerceAtLeast(1),
            durationSecs = when {
                updated.durationSecs > 0 -> updated.durationSecs
                existingTarget != null && existingTarget.durationSecs > 0 -> existingTarget.durationSecs
                else -> prevEntry.durationSecs
            },
        )
        val remaining = withoutPrev.filterNot { it.id == resolvedId }
        return (listOf(merged) + remaining).take(maxItems) to resolvedId
    }

    fun encode(items: List<SavedSongRecord>): String {
        val arr = JSONArray()
        items.forEach { arr.put(it.toJson()) }
        return JSONObject().put("version", 1).put("items", arr).toString()
    }

    fun decode(raw: String): List<SavedSongRecord> = runCatching {
        val obj = JSONObject(raw)
        val arr = obj.optJSONArray("items") ?: return emptyList()
        val out = ArrayList<SavedSongRecord>(arr.length())
        val byId = HashMap<String, Int>(arr.length())
        val byTitleBucket = HashMap<String, MutableList<Int>>(arr.length())
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i)?.let(SavedSongRecord::fromJson) ?: continue
            val buckets = canonicalLibraryTitleKeys(item.title, item.artist)
            var existingIdx = byId[item.id]?.takeIf { idx ->
                matchesRecord(out[idx], item.id, item.title, item.artist)
            } ?: -1
            if (existingIdx < 0) {
                outer@ for (bucket in buckets) {
                    val candidates = byTitleBucket[bucket] ?: continue
                    for (idx in candidates) {
                        if (matchesRecord(out[idx], item.id, item.title, item.artist)) {
                            existingIdx = idx
                            break@outer
                        }
                    }
                }
            }
            if (existingIdx >= 0) {
                val prev = out[existingIdx]
                val newer = if (item.timestampMs > prev.timestampMs) item else prev
                val older = if (item.timestampMs > prev.timestampMs) prev else item
                val merged = newer.copy(
                    id = prev.id,
                    artUrl = newer.artUrl.ifBlank { older.artUrl },
                    album = newer.album.ifBlank { older.album },
                    albumKey = newer.albumKey.ifBlank { older.albumKey },
                    entryKey = newer.entryKey.ifBlank { older.entryKey },
                    externalVideoId = newer.externalVideoId.ifBlank { older.externalVideoId },
                    albumBrowseId = newer.albumBrowseId.ifBlank { older.albumBrowseId },
                    timestampMs = maxOf(prev.timestampMs, item.timestampMs),
                    playCount = prev.playCount.coerceAtLeast(1) + item.playCount.coerceAtLeast(1),
                    durationSecs = if (newer.durationSecs > 0) newer.durationSecs else older.durationSecs,
                )
                out[existingIdx] = merged
                byId.putIfAbsent(item.id, existingIdx)
                for (bucket in buckets) {
                    val list = byTitleBucket.getOrPut(bucket) { ArrayList(2) }
                    if (existingIdx !in list) list.add(existingIdx)
                }
            } else {
                val newIdx = out.size
                out.add(item)
                byId.putIfAbsent(item.id, newIdx)
                for (bucket in buckets) {
                    byTitleBucket.getOrPut(bucket) { ArrayList(2) }.add(newIdx)
                }
            }
        }
        out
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

/** A followed/favorited artist with a cached snapshot of their songs for instant Liked Songs blending. */
data class FavoriteArtistRecord(
    val browseId: String = "",
    val name: String,
    val artUrl: String = "",
    val subscribers: String = "",
    val favoritedAtMs: Long = 0L,
    val songs: List<SavedSongRecord> = emptyList(),
) {
    val stableKey: String
        get() = browseId.trim().ifEmpty { "name:${fold(name)}" }

    fun matches(otherBrowseId: String, otherName: String): Boolean {
        val bid = browseId.trim()
        val obid = otherBrowseId.trim()
        if (bid.isNotEmpty() && obid.isNotEmpty() && bid == obid) return true
        val n1 = fold(name)
        val n2 = fold(otherName)
        return n1.isNotEmpty() && n1 == n2
    }

    fun toJson(): JSONObject = JSONObject()
        .put("browseId", browseId)
        .put("name", name)
        .put("artUrl", artUrl)
        .put("subscribers", subscribers)
        .put("favoritedAtMs", favoritedAtMs)
        .put(
            "songs",
            JSONArray().apply {
                songs.take(300).forEach { put(it.toJson()) }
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
            )
        }
    }
}

/** Pure immutable operations on followed/favorite artists and Liked Songs blending. */
object FavoriteArtistReducer {
    fun isFavorited(current: List<FavoriteArtistRecord>, browseId: String, name: String): Boolean =
        current.any { it.matches(browseId, name) }

    fun toggleFavorite(
        current: List<FavoriteArtistRecord>,
        record: FavoriteArtistRecord,
        nowMs: Long = System.currentTimeMillis(),
    ): Pair<List<FavoriteArtistRecord>, Boolean> {
        val existingIdx = current.indexOfFirst { it.matches(record.browseId, record.name) }
        return if (existingIdx >= 0) {
            current.filterNot { it.matches(record.browseId, record.name) } to false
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
        var changed = false
        val updated = current.map { existing ->
            if (!existing.matches(browseId, name)) {
                existing
            } else {
                changed = true
                existing.copy(
                    browseId = existing.browseId.ifBlank { browseId.trim() },
                    artUrl = artUrl.trim().ifBlank { existing.artUrl },
                    subscribers = subscribers.trim().ifBlank { existing.subscribers },
                    songs = if (songs.isNotEmpty()) songs.distinctBy { it.id }.take(300) else existing.songs,
                )
            }
        }
        return if (changed) updated else current
    }

    fun mergeLikedWithFollowedArtists(
        likedSongs: List<SavedSongRecord>,
        favoriteArtists: List<FavoriteArtistRecord>,
        includeFollowed: Boolean,
    ): List<SavedSongRecord> {
        if (!includeFollowed || favoriteArtists.isEmpty()) return likedSongs
        val seen = HashSet<String>(likedSongs.size + favoriteArtists.sumOf { it.songs.size })
        val merged = ArrayList<SavedSongRecord>(likedSongs.size + 32)
        for (s in likedSongs) {
            if (seen.add(s.id)) merged.add(s)
        }
        for (artist in favoriteArtists) {
            for (s in artist.songs) {
                if (seen.add(s.id)) merged.add(s)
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
        for (i in 0 until arr.length()) {
            val rec = arr.optJSONObject(i)?.let(FavoriteArtistRecord::fromJson) ?: continue
            if (out.none { it.matches(rec.browseId, rec.name) }) {
                out.add(rec)
            }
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
