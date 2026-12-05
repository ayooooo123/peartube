package com.peartube.app

import android.util.AtomicFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import kotlin.math.exp
import kotlin.math.ln
import kotlin.random.Random

internal const val GLOBAL_RADIO_SOURCE_LABEL = "Global Radio"

enum class RadioSeedKind {
    CoreFavorite,
    RecentMood,
    FollowedArtist,
    LibraryAnchor,
    RelatedBridge,
    DiscoveryFallback,
}

data class RadioSeed(
    val kind: RadioSeedKind,
    val artist: String,
    val title: String = "",
    val videoId: String = "",
    val browseId: String = "",
    val radioPlaylistId: String = "",
    val radioParams: String = "",
    val weight: Double = 1.0,
) {
    val stableKey: String
        get() = buildString {
            append(kind.name)
            append(':')
            append(fold(artist))
            if (title.isNotBlank()) {
                append('|')
                append(normalizeRadioTitle(title))
            }
            if (videoId.isNotBlank()) {
                append('|')
                append(videoId.trim())
            }
        }
}

data class ArtistAffinity(
    val normalizedArtist: String,
    val displayName: String,
    val score: Double,
    val browseId: String = "",
    val radioPlaylistId: String = "",
    val radioParams: String = "",
    val libraryTrackCount: Int = 0,
    val likedTrackCount: Int = 0,
)

data class TasteProfile(
    val artistAffinities: Map<String, ArtistAffinity>,
    val topArtists: List<ArtistAffinity>,
    val songSeeds: List<RadioSeed>,
    val artistSeeds: List<RadioSeed>,
    val libraryTrackSignatures: Set<String>,
    val likedTrackSignatures: Set<String>,
    val recentTrackSignatures: Set<String>,
    val knownVideoIds: Set<String>,
) {
    val knownTrackSignatures: Set<String>
        get() = libraryTrackSignatures + likedTrackSignatures + recentTrackSignatures

    val hasPersonalSignals: Boolean
        get() = topArtists.isNotEmpty() || songSeeds.isNotEmpty()
}

data class RadioCandidate(
    val suggestion: RadioTrackSuggestion,
    val sourceSeed: RadioSeed,
    val rankInPool: Int,
    val fromRelatedArtist: Boolean = false,
)

data class RankedRadioPick(
    val suggestion: RadioTrackSuggestion,
    val score: Double,
    val reason: String,
    val consensusCount: Int,
    val isNewArtist: Boolean,
)

data class FastStartSeedGatherResult(
    val initialCandidates: List<RadioCandidate>,
    val lateMergeJob: Job?,
)

enum class TrackFeedbackKind {
    Completed,
    Liked,
    QuickSkip,
    Disliked,
}

data class TasteFeedbackSnapshot(
    val artistAdjustments: Map<String, Double> = emptyMap(),
    val suppressedTracks: Map<String, Long> = emptyMap(),
    val positiveSeeds: List<SavedSongRecord> = emptyList(),
)

private val RADIO_TITLE_PARENS_RE = Regex(
    """\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|official\s+(?:audio|video|music\s+video|lyric\s+video|visualizer)|lyrics?|audio|hd|hq|4k|remaster(?:ed)?(?:\s+\d{4})?|deluxe(?:\s+edition)?|explicit|clean|radio\s+edit|album\s+version|single\s+version|topic)\b[^\)\]]*[\)\]]""",
    RegexOption.IGNORE_CASE,
)
private val RADIO_TITLE_FEAT_TAIL_RE = Regex(
    """\s+(?:feat\.?|ft\.?|featuring)\b.*$""",
    RegexOption.IGNORE_CASE,
)
private val RADIO_TITLE_DASH_NOISE_RE = Regex(
    """\s+[-–—]\s+(?:remaster(?:ed)?(?:\s+\d{4})?|official\s+(?:audio|video|music\s+video)|radio\s+edit|single\s+version|album\s+version).*$""",
    RegexOption.IGNORE_CASE,
)
private val RADIO_JUNK_KEYWORDS = listOf(
    "karaoke",
    "instrumental version",
    "slowed + reverb",
    "slowed and reverb",
    "sped up",
    "nightcore",
    "8d audio",
    "1 hour",
    "10 hours",
    "full album",
    "podcast",
    "interview",
    "reaction",
    "guitar cover",
    "piano cover",
    "drum cover",
    "bass cover",
    "tutorial",
    "lesson",
    "ringtone",
)

private const val DAY_MS = 86_400_000L
private const val QUICK_SKIP_SUPPRESS_DAYS = 30L
private const val PERMANENT_SUPPRESS_UNTIL = Long.MAX_VALUE / 2L
private const val MIN_RADIO_DURATION_SECS = 75
private const val MAX_RADIO_DURATION_SECS = 660

internal fun normalizeRadioTitle(raw: String): String {
    val stripped = raw
        .replace(RADIO_TITLE_PARENS_RE, " ")
        .replace(RADIO_TITLE_DASH_NOISE_RE, "")
        .replace(RADIO_TITLE_FEAT_TAIL_RE, "")
        .trim()
    return fold(stripped.ifEmpty { raw })
}

internal fun canonicalRadioTrackSignature(artist: String, title: String): String {
    val normArtist = fold(ExternalDiscoveryApi.extractPrimaryArtist(artist).ifBlank { artist })
    val normTitle = normalizeRadioTitle(title)
    if (normArtist.isEmpty() || normTitle.isEmpty()) return ""
    return "$normArtist|$normTitle"
}

/**
 * Pure-JVM recommendation and sequencing engine for Global Radio.
 *
 * Combines liked songs, followed artists, recent listening, local library taste, and real-time
 * session feedback (completions, likes, quick skips, dislikes) into stratified multi-seed queries,
 * strict novelty filtering, consensus-boosted scoring, and diversity-constrained flow sequencing.
 */
object GlobalRadioEngine {
    fun buildTasteProfile(
        likedSongs: List<SavedSongRecord>,
        recentSongs: List<SavedSongRecord>,
        favoriteArtists: List<FavoriteArtistRecord>,
        libraryTracks: List<TrackRow>,
        feedback: TasteFeedbackSnapshot = TasteFeedbackSnapshot(),
        nowMs: Long = System.currentTimeMillis(),
    ): TasteProfile {
        val artistScores = LinkedHashMap<String, Double>()
        val artistDisplay = HashMap<String, String>()
        val artistBrowseIds = HashMap<String, String>()
        val artistLibCounts = HashMap<String, Int>()
        val artistLikedCounts = HashMap<String, Int>()

        val librarySigs = HashSet<String>(libraryTracks.size)
        val likedSigs = HashSet<String>(likedSongs.size)
        val recentSigs = HashSet<String>(recentSongs.size)
        val knownVideoIds = HashSet<String>()

        fun bumpArtist(rawArtist: String, delta: Double) {
            val primary = ExternalDiscoveryApi.extractPrimaryArtist(rawArtist).ifBlank { rawArtist.trim() }
            val norm = fold(primary)
            if (norm.isEmpty()) return
            artistDisplay.putIfAbsent(norm, primary)
            artistScores[norm] = (artistScores[norm] ?: 0.0) + delta
        }

        // 1. Library tracks (background taste + strict novelty index)
        val libCountByArtist = HashMap<String, Int>()
        for (row in libraryTracks) {
            val sig = canonicalRadioTrackSignature(row.artist, row.name)
            if (sig.isNotEmpty()) librarySigs.add(sig)
            val primary = ExternalDiscoveryApi.extractPrimaryArtist(row.artist).ifBlank { row.artist.trim() }
            val norm = fold(primary)
            if (norm.isNotEmpty()) {
                artistDisplay.putIfAbsent(norm, primary)
                libCountByArtist[norm] = (libCountByArtist[norm] ?: 0) + 1
            }
        }
        for ((norm, count) in libCountByArtist) {
            artistLibCounts[norm] = count
            // Diminishing returns so one 80-track box set does not drown out liked songs.
            val libWeight = (0.55 * ln(1.0 + count.toDouble())).coerceAtMost(2.2)
            artistScores[norm] = (artistScores[norm] ?: 0.0) + libWeight
        }

        // 2. Liked songs (strongest explicit positive signal)
        val songSeedMap = LinkedHashMap<String, RadioSeed>()
        for (song in likedSongs) {
            val sig = canonicalRadioTrackSignature(song.artist, song.title)
            if (sig.isNotEmpty()) likedSigs.add(sig)
            if (song.externalVideoId.length == 11) knownVideoIds.add(song.externalVideoId)
            val decay = 0.45 + 0.55 * recencyDecay(song.timestampMs, nowMs, halfLifeDays = 45.0)
            val playBoost = 1.0 + 0.45 * ln(1.0 + song.playCount.coerceAtLeast(1).toDouble())
            val weight = 3.0 * decay * playBoost
            val primary = ExternalDiscoveryApi.extractPrimaryArtist(song.artist).ifBlank { song.artist.trim() }
            val norm = fold(primary)
            if (norm.isNotEmpty()) {
                artistLikedCounts[norm] = (artistLikedCounts[norm] ?: 0) + 1
                bumpArtist(primary, weight)
            }
            if (sig.isNotEmpty() || song.externalVideoId.length == 11) {
                val seed = RadioSeed(
                    kind = RadioSeedKind.CoreFavorite,
                    artist = primary,
                    title = song.title.trim(),
                    videoId = song.externalVideoId.trim(),
                    weight = weight,
                )
                val key = sig.ifEmpty { song.externalVideoId }
                val prev = songSeedMap[key]
                if (prev == null || seed.weight > prev.weight) {
                    songSeedMap[key] = seed
                }
            }
        }

        // 3. Followed / favorite artists (explicit artist preference)
        for (fav in favoriteArtists) {
            val primary = fav.name.trim()
            val norm = fold(primary)
            if (norm.isEmpty()) continue
            artistDisplay[norm] = primary
            if (fav.browseId.isNotBlank()) artistBrowseIds[norm] = fav.browseId.trim()
            artistScores[norm] = (artistScores[norm] ?: 0.0) + 2.8
            fav.songs.take(2).forEachIndexed { idx, song ->
                val sig = canonicalRadioTrackSignature(primary, song.title)
                if (song.externalVideoId.length == 11) knownVideoIds.add(song.externalVideoId)
                val key = sig.ifEmpty { song.externalVideoId }
                if (key.isNotEmpty() && !songSeedMap.containsKey(key)) {
                    songSeedMap[key] = RadioSeed(
                        kind = RadioSeedKind.FollowedArtist,
                        artist = primary,
                        title = song.title.trim(),
                        videoId = song.externalVideoId.trim(),
                        browseId = fav.browseId.trim(),
                        weight = 2.4 - (idx * 0.25),
                    )
                }
            }
        }

        // 4. Recent listening history (current mood + novelty exclusion for recent 60 tracks)
        recentSongs.take(60).forEachIndexed { idx, song ->
            val sig = canonicalRadioTrackSignature(song.artist, song.title)
            if (sig.isNotEmpty()) recentSigs.add(sig)
            if (song.externalVideoId.length == 11) knownVideoIds.add(song.externalVideoId)
            val decay = recencyDecay(song.timestampMs, nowMs, halfLifeDays = 14.0)
            val playBoost = 1.0 + 0.35 * ln(1.0 + song.playCount.coerceAtLeast(1).toDouble())
            val rankDecay = 1.0 / (1.0 + 0.05 * idx)
            val weight = 2.0 * decay * playBoost * rankDecay
            val primary = ExternalDiscoveryApi.extractPrimaryArtist(song.artist).ifBlank { song.artist.trim() }
            bumpArtist(primary, weight)
            if (idx < 20 && (sig.isNotEmpty() || song.externalVideoId.length == 11)) {
                val key = sig.ifEmpty { song.externalVideoId }
                val existing = songSeedMap[key]
                val moodWeight = weight * 1.15
                if (existing == null) {
                    songSeedMap[key] = RadioSeed(
                        kind = RadioSeedKind.RecentMood,
                        artist = primary,
                        title = song.title.trim(),
                        videoId = song.externalVideoId.trim(),
                        weight = moodWeight,
                    )
                } else {
                    songSeedMap[key] = existing.copy(weight = existing.weight + moodWeight * 0.5)
                }
            }
        }

        // 5. Real-time session & persisted radio feedback
        for ((normArtist, adj) in feedback.artistAdjustments) {
            if (normArtist.isEmpty()) continue
            val current = artistScores[normArtist] ?: 0.0
            artistScores[normArtist] = current + adj
        }
        for (pos in feedback.positiveSeeds) {
            val sig = canonicalRadioTrackSignature(pos.artist, pos.title)
            if (sig.isEmpty() && pos.externalVideoId.length != 11) continue
            val primary = ExternalDiscoveryApi.extractPrimaryArtist(pos.artist).ifBlank { pos.artist.trim() }
            val key = sig.ifEmpty { pos.externalVideoId }
            val decay = 0.5 + 0.5 * recencyDecay(pos.timestampMs, nowMs, halfLifeDays = 10.0)
            val boost = 2.7 * decay
            val existing = songSeedMap[key]
            if (existing == null || boost > existing.weight) {
                songSeedMap[key] = RadioSeed(
                    kind = RadioSeedKind.RecentMood,
                    artist = primary,
                    title = pos.title.trim(),
                    videoId = pos.externalVideoId.trim(),
                    weight = boost,
                )
            }
        }

        // 6. Add library song seeds when explicit song signals are sparse
        if (songSeedMap.size < 8 && libraryTracks.isNotEmpty()) {
            val perArtistSeen = HashMap<String, Int>()
            for (row in libraryTracks) {
                val primary = ExternalDiscoveryApi.extractPrimaryArtist(row.artist).ifBlank { row.artist.trim() }
                val norm = fold(primary)
                if (norm.isEmpty()) continue
                val count = perArtistSeen[norm] ?: 0
                if (count >= 2) continue
                perArtistSeen[norm] = count + 1
                val sig = canonicalRadioTrackSignature(primary, row.name)
                if (sig.isNotEmpty() && !songSeedMap.containsKey(sig)) {
                    songSeedMap[sig] = RadioSeed(
                        kind = RadioSeedKind.LibraryAnchor,
                        artist = primary,
                        title = row.name.trim(),
                        weight = 1.4,
                    )
                }
                if (songSeedMap.size >= 16) break
            }
        }

        val affinities = LinkedHashMap<String, ArtistAffinity>(artistScores.size)
        for ((norm, score) in artistScores) {
            val display = artistDisplay[norm] ?: norm
            affinities[norm] = ArtistAffinity(
                normalizedArtist = norm,
                displayName = display,
                score = score,
                browseId = artistBrowseIds[norm].orEmpty(),
                libraryTrackCount = artistLibCounts[norm] ?: 0,
                likedTrackCount = artistLikedCounts[norm] ?: 0,
            )
        }

        val topArtists = affinities.values
            .filter { it.score > 0.25 }
            .sortedByDescending { it.score }

        val sortedSongSeeds = songSeedMap.values
            .filter { seed ->
                val normArtist = fold(seed.artist)
                val adj = feedback.artistAdjustments[normArtist] ?: 0.0
                adj > -2.5
            }
            .sortedByDescending { it.weight }

        val artistSeeds = topArtists.take(16).map { aff ->
            RadioSeed(
                kind = if (aff.browseId.isNotBlank()) RadioSeedKind.FollowedArtist else RadioSeedKind.LibraryAnchor,
                artist = aff.displayName,
                browseId = aff.browseId,
                radioPlaylistId = aff.radioPlaylistId,
                radioParams = aff.radioParams,
                weight = aff.score.coerceAtMost(8.0),
            )
        }

        return TasteProfile(
            artistAffinities = affinities,
            topArtists = topArtists,
            songSeeds = sortedSongSeeds,
            artistSeeds = artistSeeds,
            libraryTrackSignatures = librarySigs,
            likedTrackSignatures = likedSigs,
            recentTrackSignatures = recentSigs,
            knownVideoIds = knownVideoIds,
        )
    }

    /**
     * Picks up to [targetCount] artist-distinct seeds stratified across core favorites, recent mood,
     * followed/library artists, and deeper favorites so every radio spin covers distinct facets of
     * the user's taste without repeating the exact same starting sequence.
     */
    fun selectDiverseSeeds(
        profile: TasteProfile,
        targetCount: Int = 5,
        recentSeedKeys: Set<String> = emptySet(),
        rng: Random = Random.Default,
    ): List<RadioSeed> {
        if (targetCount <= 0) return emptyList()
        val chosen = ArrayList<RadioSeed>(targetCount)
        val usedArtists = HashSet<String>(targetCount * 2)

        fun pickFrom(pool: List<RadioSeed>): RadioSeed? {
            val eligible = pool.filter { seed ->
                val norm = fold(seed.artist)
                norm.isNotEmpty() && norm !in usedArtists
            }
            if (eligible.isEmpty()) return null
            val picked = weightedPick(eligible, recentSeedKeys, rng) ?: return null
            usedArtists.add(fold(picked.artist))
            return picked
        }

        val coreSongs = profile.songSeeds.filter { it.kind == RadioSeedKind.CoreFavorite }
        val moodSongs = profile.songSeeds.filter { it.kind == RadioSeedKind.RecentMood }
        val otherSongs = profile.songSeeds.filter {
            it.kind != RadioSeedKind.CoreFavorite && it.kind != RadioSeedKind.RecentMood
        }

        // Slot 1: Top core favorite song
        pickFrom(coreSongs.take(12))?.let(chosen::add)
        // Slot 2: Recent mood / positive radio listen
        if (chosen.size < targetCount) {
            pickFrom(moodSongs.take(10))?.let(chosen::add)
        }
        // Slot 3: Artist radio / related-artists expansion seed
        if (chosen.size < targetCount) {
            pickFrom(profile.artistSeeds.take(12))?.let(chosen::add)
        }
        // Slot 4: Deeper favorite (rank 2..24) so neglected favorites surface too
        if (chosen.size < targetCount) {
            val deeperCore = if (coreSongs.size > 3) coreSongs.drop(2).take(22) else coreSongs
            pickFrom(deeperCore)?.let(chosen::add)
        }
        // Slot 5+: Fill remaining slots across all remaining song + artist seeds
        val combinedPool = profile.songSeeds + otherSongs + profile.artistSeeds
        while (chosen.size < targetCount) {
            val next = pickFrom(combinedPool) ?: break
            chosen.add(next)
        }
        return chosen
    }

    /**
     * Checks whether a candidate track looks like karaoke, slowed/reverb, podcast, tutorial, or
     * extreme-duration filler — unless the user's own taste seeds explicitly include that keyword.
     */
    fun isLowQualityJunk(
        title: String,
        artist: String,
        durationSecs: Int,
        allowedKeywords: Set<String> = emptySet(),
    ): Boolean {
        if (durationSecs in 1 until MIN_RADIO_DURATION_SECS || durationSecs > MAX_RADIO_DURATION_SECS) {
            return true
        }
        val combined = "${title.lowercase()} ${artist.lowercase()}"
        for (kw in RADIO_JUNK_KEYWORDS) {
            if (kw !in allowedKeywords && combined.contains(kw)) {
                return true
            }
        }
        return false
    }

    /**
     * Deduplicates, filters for strict novelty (never replaying library/liked/recent/session songs
     * unless candidates are exhausted), scores by multi-seed consensus + taste affinity + online
     * feedback, and sequences the final radio mix for smooth artist diversity and strong opening tracks.
     */
    fun rankAndSequence(
        candidates: List<RadioCandidate>,
        profile: TasteProfile,
        feedback: TasteFeedbackSnapshot = TasteFeedbackSnapshot(),
        sessionPlayedVideoIds: Set<String> = emptySet(),
        sessionPlayedSignatures: Set<String> = emptySet(),
        desiredCount: Int = 20,
        nowMs: Long = System.currentTimeMillis(),
        rng: Random = Random.Default,
    ): List<RankedRadioPick> {
        if (candidates.isEmpty() || desiredCount <= 0) return emptyList()

        val allowedKeywords = extractAllowedJunkKeywords(profile)
        val activeSuppressed = feedback.suppressedTracks
            .filterValues { expiresAt -> expiresAt > nowMs }
            .keys

        // Merge duplicate songs across independent seeds so consensus is rewarded.
        class MergedCandidate(
            var best: RadioTrackSuggestion,
            val distinctSeeds: LinkedHashSet<String> = LinkedHashSet(),
            var bestSeedWeight: Double = 0.0,
            var seedScoreSum: Double = 0.0,
            var bestReasonSeed: RadioSeed,
            var fromRelatedArtist: Boolean = false,
        )

        val merged = LinkedHashMap<String, MergedCandidate>()
        for (cand in candidates) {
            val s = cand.suggestion
            if (s.videoId.length != 11 || s.title.isBlank() || s.artist.isBlank()) continue
            val sig = canonicalRadioTrackSignature(s.artist, s.title)
            if (sig.isEmpty()) continue
            val rankScore = cand.sourceSeed.weight / (1.0 + 0.14 * cand.rankInPool.coerceAtLeast(0))
            val existing = merged[sig]
            if (existing == null) {
                val entry = MergedCandidate(
                    best = s,
                    bestSeedWeight = cand.sourceSeed.weight,
                    seedScoreSum = rankScore,
                    bestReasonSeed = cand.sourceSeed,
                    fromRelatedArtist = cand.fromRelatedArtist,
                )
                entry.distinctSeeds.add(cand.sourceSeed.stableKey)
                merged[sig] = entry
            } else {
                if (existing.distinctSeeds.add(cand.sourceSeed.stableKey)) {
                    existing.seedScoreSum += rankScore
                }
                if (cand.sourceSeed.weight > existing.bestSeedWeight) {
                    existing.bestSeedWeight = cand.sourceSeed.weight
                    existing.bestReasonSeed = cand.sourceSeed
                }
                if (cand.fromRelatedArtist) existing.fromRelatedArtist = true
                if (existing.best.artUrl.isBlank() && s.artUrl.isNotBlank()) {
                    existing.best = s
                }
            }
        }

        fun scoreEntry(sig: String, m: MergedCandidate): RankedRadioPick {
            val s = m.best
            val primaryArtist = ExternalDiscoveryApi.extractPrimaryArtist(s.artist).ifBlank { s.artist.trim() }
            val normArtist = fold(primaryArtist)
            val aff = profile.artistAffinities[normArtist]
            val isNewArtist = (aff == null || (aff.libraryTrackCount == 0 && aff.likedTrackCount == 0))

            val consensusCount = m.distinctSeeds.size
            // Multi-seed consensus is the strongest signal that a brand-new song fits the user's taste.
            val consensusBoost = (consensusCount - 1).coerceAtLeast(0) * 2.6

            val artistBoost = when {
                m.fromRelatedArtist && isNewArtist -> 2.0
                aff != null && isNewArtist && aff.score > 0.0 -> 1.5 * (aff.score / 3.0).coerceIn(0.4, 1.5)
                aff != null && aff.score > 0.0 -> 0.85 * (aff.score / 3.5).coerceIn(0.3, 1.3)
                else -> 0.45
            }
            // Slight bonus for brand-new artists so Global Radio continuously widens horizons.
            val noveltyArtistBonus = if (isNewArtist) 0.55 else 0.0
            val feedbackAdj = (feedback.artistAdjustments[normArtist] ?: 0.0).coerceIn(-6.0, 3.0)
            val jitter = (rng.nextDouble() * 0.44) - 0.22
            val totalScore = m.seedScoreSum + consensusBoost + artistBoost + noveltyArtistBonus + feedbackAdj + jitter

            val reason = when {
                consensusCount >= 2 -> "Matched from your favorites"
                m.fromRelatedArtist && m.bestReasonSeed.artist.isNotBlank() -> "Similar to ${m.bestReasonSeed.artist}"
                isNewArtist && m.bestReasonSeed.artist.isNotBlank() -> "Discovery via ${m.bestReasonSeed.artist}"
                m.bestReasonSeed.artist.isNotBlank() -> "Because you like ${m.bestReasonSeed.artist}"
                else -> "Global Radio pick"
            }

            return RankedRadioPick(
                suggestion = s,
                score = totalScore,
                reason = reason,
                consensusCount = consensusCount,
                isNewArtist = isNewArtist,
            )
        }

        val strictNovel = ArrayList<RankedRadioPick>()
        val recentRelaxed = ArrayList<RankedRadioPick>()
        val libraryRelaxed = ArrayList<RankedRadioPick>()

        for ((sig, m) in merged) {
            val s = m.best
            val trackId = canonicalSongId(s.title, s.artist, externalVideoId = s.videoId)
            if (s.videoId in sessionPlayedVideoIds || sig in sessionPlayedSignatures) continue
            if (sig in activeSuppressed || trackId in activeSuppressed) continue
            if (isLowQualityJunk(s.title, s.artist, s.durationSecs, allowedKeywords)) continue

            val normArtist = fold(ExternalDiscoveryApi.extractPrimaryArtist(s.artist).ifBlank { s.artist })
            val artistAdj = feedback.artistAdjustments[normArtist] ?: 0.0
            if (artistAdj <= -3.5) continue

            val inLibraryOrLiked = sig in profile.libraryTrackSignatures ||
                sig in profile.likedTrackSignatures ||
                s.videoId in profile.knownVideoIds
            val inRecent = sig in profile.recentTrackSignatures

            val scored = scoreEntry(sig, m)
            when {
                !inLibraryOrLiked && !inRecent -> strictNovel.add(scored)
                !inLibraryOrLiked -> recentRelaxed.add(scored)
                else -> libraryRelaxed.add(scored)
            }
        }

        // Strongly prefer 100% novel songs; only relax novelty when truly starved (< 3 strict novel picks).
        val pool = ArrayList<RankedRadioPick>(desiredCount * 2)
        pool.addAll(strictNovel.sortedByDescending { it.score })
        if (pool.size < 3.coerceAtMost(desiredCount)) {
            pool.addAll(recentRelaxed.sortedByDescending { it.score })
        }
        if (pool.isEmpty()) {
            pool.addAll(libraryRelaxed.sortedByDescending { it.score })
        }

        return sequenceForFlow(pool, profile, desiredCount)
    }

    /**
     * Sequences scored candidates for smooth listening flow:
     * - Opening 2 tracks come from highest-confidence taste matches (instant hook).
     * - No back-to-back same artist (minimum 3-track spacing).
     * - Max 2 tracks per artist in a batch (max 1 if the user already owns >= 5 tracks by them).
     * - Maintains healthy discovery cadence (~30%+ brand-new artists when available).
     */
    private fun sequenceForFlow(
        sortedPool: List<RankedRadioPick>,
        profile: TasteProfile,
        desiredCount: Int,
    ): List<RankedRadioPick> {
        if (sortedPool.isEmpty()) return emptyList()
        val remaining = sortedPool.toMutableList()
        val out = ArrayList<RankedRadioPick>(desiredCount.coerceAtMost(remaining.size))
        val artistCounts = HashMap<String, Int>()
        val recentArtists = ArrayDeque<String>()
        var consecutiveKnownArtists = 0

        while (out.size < desiredCount && remaining.isNotEmpty()) {
            val isOpeningHook = out.size < 2
            val wantNewArtist = !isOpeningHook && consecutiveKnownArtists >= 2

            var bestIdx = -1
            var bestAdjusted = Double.NEGATIVE_INFINITY

            for (i in remaining.indices) {
                val cand = remaining[i]
                val normArtist = fold(
                    ExternalDiscoveryApi.extractPrimaryArtist(cand.suggestion.artist)
                        .ifBlank { cand.suggestion.artist },
                )
                val usedCount = artistCounts[normArtist] ?: 0
                val libCount = profile.artistAffinities[normArtist]?.libraryTrackCount ?: 0
                val artistCap = if (libCount >= 5) 1 else 2

                // Hard cap & cooldown on pass 1
                if (usedCount >= artistCap) continue
                if (normArtist in recentArtists) continue

                var adj = cand.score
                if (isOpeningHook) {
                    if (cand.consensusCount >= 2) adj += 1.2
                } else if (wantNewArtist && cand.isNewArtist) {
                    adj += 1.4
                }
                if (usedCount > 0) {
                    adj -= 1.25 * usedCount
                }
                if (adj > bestAdjusted) {
                    bestAdjusted = adj
                    bestIdx = i
                }
            }

            // Relax artist spacing only if strict constraints eliminated every remaining candidate.
            if (bestIdx == -1) {
                bestIdx = remaining.indices.firstOrNull { idx ->
                    val norm = fold(remaining[idx].suggestion.artist)
                    recentArtists.lastOrNull() != norm
                } ?: 0
            }

            val picked = remaining.removeAt(bestIdx)
            val normArtist = fold(
                ExternalDiscoveryApi.extractPrimaryArtist(picked.suggestion.artist)
                    .ifBlank { picked.suggestion.artist },
            )
            out.add(picked)
            artistCounts[normArtist] = (artistCounts[normArtist] ?: 0) + 1
            recentArtists.addLast(normArtist)
            while (recentArtists.size > 3) recentArtists.removeFirst()
            consecutiveKnownArtists = if (picked.isNewArtist) 0 else consecutiveKnownArtists + 1
        }

        return out
    }

    /**
     * Progressively gathers candidates across [seeds] without letting the slowest seed block
     * initial playback:
     * - Returns early once [minInitialSeeds] non-empty seeds + [minInitialCandidates] tracks have
     *   landed (allowing a brief [consensusGraceMs] window for sibling fast seeds).
     * - Returns immediately at [softDeadlineMs] if any candidates are ready.
     * - On slow links where nothing arrives by [softDeadlineMs], waits up to [hardDeadlineMs] and
     *   returns the instant the first non-empty seed resolves.
     * - Remaining in-flight seeds keep running on [backgroundScope] under the returned
     *   [FastStartSeedGatherResult.lateMergeJob] and emit into [onLateCandidates] as they finish.
     */
    suspend fun gatherSeedsFastStart(
        seeds: List<RadioSeed>,
        backgroundScope: CoroutineScope,
        parentJob: Job? = null,
        softDeadlineMs: Long = 1_800L,
        consensusGraceMs: Long = 350L,
        hardDeadlineMs: Long = 6_000L,
        minInitialSeeds: Int = 2,
        minInitialCandidates: Int = 10,
        fetchSeed: suspend (RadioSeed) -> List<RadioCandidate>,
        onLateCandidates: suspend (List<RadioCandidate>) -> Unit = {},
    ): FastStartSeedGatherResult {
        if (seeds.isEmpty()) return FastStartSeedGatherResult(emptyList(), null)
        val effectiveMinSeeds = minInitialSeeds.coerceIn(1, seeds.size)
        val channel = Channel<List<RadioCandidate>>(Channel.UNLIMITED)
        val workerParent = SupervisorJob(parentJob ?: backgroundScope.coroutineContext[Job])

        for (seed in seeds) {
            backgroundScope.launch(workerParent + Dispatchers.IO) {
                val batch = try {
                    fetchSeed(seed)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    emptyList()
                }
                channel.trySend(batch)
            }
        }

        val initial = ArrayList<RadioCandidate>(120)
        var received = 0
        var nonEmptySeeds = 0
        var consensusReachedAtMs = -1L
        val startNano = System.nanoTime()

        try {
            while (received < seeds.size) {
                val elapsedMs = (System.nanoTime() - startNano) / 1_000_000L
                val deadlineMs = when {
                    consensusReachedAtMs >= 0L -> minOf(softDeadlineMs, consensusReachedAtMs + consensusGraceMs)
                    initial.isNotEmpty() -> softDeadlineMs
                    else -> hardDeadlineMs
                }
                val remainingMs = deadlineMs - elapsedMs
                if (remainingMs <= 0L) break

                val batch = withTimeoutOrNull(remainingMs) { channel.receive() } ?: break
                received++
                if (batch.isNotEmpty()) {
                    initial.addAll(batch)
                    nonEmptySeeds++
                    val afterMs = (System.nanoTime() - startNano) / 1_000_000L
                    if (afterMs >= softDeadlineMs) break
                    if (consensusReachedAtMs < 0L &&
                        nonEmptySeeds >= effectiveMinSeeds &&
                        initial.size >= minInitialCandidates
                    ) {
                        consensusReachedAtMs = afterMs
                    }
                }
            }
        } catch (ce: CancellationException) {
            workerParent.cancel()
            channel.close()
            throw ce
        }

        if (received >= seeds.size || initial.isEmpty()) {
            if (initial.isEmpty()) {
                workerParent.cancel()
            } else {
                workerParent.complete()
            }
            channel.close()
            return FastStartSeedGatherResult(initial, null)
        }

        val remainingCount = seeds.size - received
        backgroundScope.launch(workerParent + Dispatchers.IO) {
            try {
                val drainDeadlineMs = (hardDeadlineMs + 4_000L).coerceAtLeast(5_000L)
                val drainStartNano = System.nanoTime()
                var drained = 0
                while (drained < remainingCount) {
                    val leftMs = drainDeadlineMs - ((System.nanoTime() - drainStartNano) / 1_000_000L)
                    if (leftMs <= 0L) break
                    val lateBatch = withTimeoutOrNull(leftMs) { channel.receive() } ?: break
                    drained++
                    if (lateBatch.isNotEmpty()) {
                        onLateCandidates(lateBatch)
                    }
                }
            } finally {
                channel.close()
                workerParent.cancel()
            }
        }
        return FastStartSeedGatherResult(initial, workerParent)
    }

    /** Builds a short, human subtitle describing what the Global Radio is tuned to. */
    fun buildTasteSubtitle(profile: TasteProfile): String {
        val names = profile.topArtists
            .map { it.displayName.trim() }
            .filter { it.isNotEmpty() }
            .distinctBy { fold(it) }
            .take(2)
        return when (names.size) {
            0 -> "Endless new songs matched to your taste"
            1 -> "New picks tuned to ${names[0]} & similar artists"
            else -> "New picks tuned to ${names[0]}, ${names[1]} & more"
        }
    }

    private fun weightedPick(
        items: List<RadioSeed>,
        recentSeedKeys: Set<String>,
        rng: Random,
    ): RadioSeed? {
        if (items.isEmpty()) return null
        val weights = DoubleArray(items.size) { i ->
            val base = items[i].weight.coerceAtLeast(0.1)
            if (items[i].stableKey in recentSeedKeys) base * 0.25 else base
        }
        val total = weights.sum()
        if (total <= 0.0) return items.first()
        var roll = rng.nextDouble() * total
        for (i in items.indices) {
            roll -= weights[i]
            if (roll <= 0.0) return items[i]
        }
        return items.last()
    }

    private fun recencyDecay(timestampMs: Long, nowMs: Long, halfLifeDays: Double): Double {
        if (timestampMs <= 0L || timestampMs >= nowMs) return 1.0
        val ageDays = ((nowMs - timestampMs).coerceAtLeast(0L)).toDouble() / DAY_MS.toDouble()
        return exp(-0.693147 * (ageDays / halfLifeDays)).coerceIn(0.1, 1.0)
    }

    private fun extractAllowedJunkKeywords(profile: TasteProfile): Set<String> {
        val allowed = HashSet<String>()
        for (seed in profile.songSeeds) {
            val lower = "${seed.title.lowercase()} ${seed.artist.lowercase()}"
            for (kw in RADIO_JUNK_KEYWORDS) {
                if (lower.contains(kw)) allowed.add(kw)
            }
        }
        return allowed
    }
}

/**
 * Atomic JSON store persisting real-time Global Radio learning (completed listens, likes, quick
 * skips, and dislikes) in [dataDir]/radio-taste.json so the radio gets smarter across sessions.
 */
class TasteFeedbackStore(
    private val dataDir: File,
    private val nowProvider: () -> Long = System::currentTimeMillis,
) {
    private val file = AtomicFile(File(dataDir, "radio-taste.json"))
    private val lock = Any()
    private var snapshot: TasteFeedbackSnapshot = loadLocked()

    fun snapshot(): TasteFeedbackSnapshot = synchronized(lock) { snapshot }

    fun recordFeedback(track: TrackItem, kind: TrackFeedbackKind): TasteFeedbackSnapshot {
        val nowMs = nowProvider()
        val primaryArtist = ExternalDiscoveryApi.extractPrimaryArtist(track.artist).ifBlank { track.artist.trim() }
        val normArtist = fold(primaryArtist)
        val sig = canonicalRadioTrackSignature(track.artist, track.title)
        val trackId = canonicalSongId(track.title, track.artist, track.key, track.externalVideoId)

        val updated = synchronized(lock) {
            val adj = snapshot.artistAdjustments.toMutableMap()
            val suppressed = snapshot.suppressedTracks
                .filterValues { it > nowMs }
                .toMutableMap()
            val posSeeds = snapshot.positiveSeeds.toMutableList()

            when (kind) {
                TrackFeedbackKind.Completed -> {
                    if (normArtist.isNotEmpty()) {
                        adj[normArtist] = ((adj[normArtist] ?: 0.0) + 1.2).coerceIn(-8.0, 4.5)
                    }
                    SavedSongRecord.fromTrackItem(track, nowMs)?.let { rec ->
                        posSeeds.removeAll { it.id == rec.id }
                        posSeeds.add(0, rec)
                    }
                }
                TrackFeedbackKind.Liked -> {
                    if (normArtist.isNotEmpty()) {
                        adj[normArtist] = ((adj[normArtist] ?: 0.0) + 2.2).coerceIn(-8.0, 5.5)
                    }
                    if (sig.isNotEmpty()) suppressed.remove(sig)
                    if (trackId.isNotEmpty()) suppressed.remove(trackId)
                    SavedSongRecord.fromTrackItem(track, nowMs)?.let { rec ->
                        posSeeds.removeAll { it.id == rec.id }
                        posSeeds.add(0, rec)
                    }
                }
                TrackFeedbackKind.QuickSkip -> {
                    if (normArtist.isNotEmpty()) {
                        adj[normArtist] = ((adj[normArtist] ?: 0.0) - 1.8).coerceIn(-8.0, 5.5)
                    }
                    val until = nowMs + QUICK_SKIP_SUPPRESS_DAYS * DAY_MS
                    if (sig.isNotEmpty()) suppressed[sig] = until
                    if (trackId.isNotEmpty()) suppressed[trackId] = until
                }
                TrackFeedbackKind.Disliked -> {
                    if (normArtist.isNotEmpty()) {
                        adj[normArtist] = ((adj[normArtist] ?: 0.0) - 3.5).coerceIn(-8.0, 5.5)
                    }
                    if (sig.isNotEmpty()) suppressed[sig] = PERMANENT_SUPPRESS_UNTIL
                    if (trackId.isNotEmpty()) suppressed[trackId] = PERMANENT_SUPPRESS_UNTIL
                    if (trackId.isNotEmpty()) posSeeds.removeAll { it.id == trackId }
                }
            }

            // Keep maps bounded so disk usage stays tiny forever.
            val boundedAdj = if (adj.size > 200) {
                adj.entries.sortedByDescending { kotlin.math.abs(it.value) }.take(200).associate { it.key to it.value }
            } else {
                adj
            }
            val boundedSuppressed = if (suppressed.size > 300) {
                suppressed.entries.sortedByDescending { it.value }.take(300).associate { it.key to it.value }
            } else {
                suppressed
            }
            val next = TasteFeedbackSnapshot(
                artistAdjustments = boundedAdj,
                suppressedTracks = boundedSuppressed,
                positiveSeeds = posSeeds.take(24),
            )
            snapshot = next
            saveLocked(next)
            next
        }
        return updated
    }

    private fun loadLocked(): TasteFeedbackSnapshot {
        val raw = runCatching { file.openRead().bufferedReader().use { it.readText() } }.getOrNull()
            ?: return TasteFeedbackSnapshot()
        return runCatching {
            val root = JSONObject(raw)
            val adjObj = root.optJSONObject("artistAdjustments")
            val adj = LinkedHashMap<String, Double>()
            if (adjObj != null) {
                val keys = adjObj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val v = adjObj.optDouble(k, Double.NaN)
                    if (k.isNotBlank() && v.isFinite()) adj[k] = v
                }
            }
            val supObj = root.optJSONObject("suppressedTracks")
            val sup = LinkedHashMap<String, Long>()
            if (supObj != null) {
                val keys = supObj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val v = supObj.optLong(k, 0L)
                    if (k.isNotBlank() && v > 0L) sup[k] = v
                }
            }
            val posArr = root.optJSONArray("positiveSeeds")
            val pos = ArrayList<SavedSongRecord>()
            if (posArr != null) {
                for (i in 0 until posArr.length()) {
                    posArr.optJSONObject(i)?.let { SavedSongRecord.fromJson(it) }?.let(pos::add)
                }
            }
            TasteFeedbackSnapshot(
                artistAdjustments = adj,
                suppressedTracks = sup,
                positiveSeeds = pos,
            )
        }.getOrDefault(TasteFeedbackSnapshot())
    }

    private fun saveLocked(snap: TasteFeedbackSnapshot) {
        var out: FileOutputStream? = null
        try {
            dataDir.mkdirs()
            val root = JSONObject()
            val adjObj = JSONObject()
            snap.artistAdjustments.forEach { (k, v) -> adjObj.put(k, v) }
            val supObj = JSONObject()
            snap.suppressedTracks.forEach { (k, v) -> supObj.put(k, v) }
            val posArr = JSONArray()
            snap.positiveSeeds.forEach { posArr.put(it.toJson()) }
            root.put("artistAdjustments", adjObj)
            root.put("suppressedTracks", supObj)
            root.put("positiveSeeds", posArr)
            out = file.startWrite()
            out.write(root.toString().toByteArray(Charsets.UTF_8))
            file.finishWrite(out)
        } catch (_: Exception) {
            out?.let(file::failWrite)
        }
    }
}
