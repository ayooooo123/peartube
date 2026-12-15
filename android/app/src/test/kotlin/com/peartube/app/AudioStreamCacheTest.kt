package com.peartube.app

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

class AudioStreamCacheTest {
    private fun libraryTrack(n: Int): TrackItem {
        val e = Entry(
            key = "lib-track-$n",
            id = "album:abc:s01e0$n",
            title = "Miles Davis · Kind of Blue",
            size = 10_000_000L,
            sha256 = "sha-$n",
            local = true,
            streamUrl = "http://127.0.0.1:41234/?key=abc&blob=$n",
            season = 1,
            episode = n,
            music = MusicMeta(title = "Track $n", artist = "Miles Davis"),
        )
        return TrackItem(
            entry = e,
            title = "Track $n",
            artist = "Miles Davis",
            album = "Kind of Blue",
            albumKey = "album:abc",
            hue = 200,
            seed = n.toLong(),
            trackNo = "0$n",
            disc = 1,
            track = n,
        )
    }

    @Test
    fun upcomingTracksReturnsNextThreeAndWrapsOnlyWhenRepeatAll() {
        val tracks = (1..6).map(::libraryTrack)
        val atStart = MusicQueue.playList(MusicState(), tracks, startIndex = 0, sourceLabel = "Album", shuffleOn = false).state
        assertEquals(
            listOf("lib-track-2", "lib-track-3", "lib-track-4"),
            MusicQueue.upcomingTracks(atStart, count = 3).map { it.key },
        )

        val nearEndOff = MusicQueue.jumpTo(atStart, orderIndex = 4).state
        assertEquals(
            listOf("lib-track-6"),
            MusicQueue.upcomingTracks(nearEndOff, count = 3).map { it.key },
        )

        val nearEndRepeatAll = nearEndOff.copy(repeat = RepeatMode.All)
        assertEquals(
            listOf("lib-track-6", "lib-track-1", "lib-track-2"),
            MusicQueue.upcomingTracks(nearEndRepeatAll, count = 3).map { it.key },
        )

        val single = MusicQueue.playList(MusicState(), listOf(libraryTrack(1)), startIndex = 0, sourceLabel = "Single", shuffleOn = false).state
        assertTrue(MusicQueue.upcomingTracks(single, count = 3).isEmpty())
    }

    @Test
    fun persistedLibraryTrackStripsStaleLoopbackPortWhileKeepingExternalUrl() {
        val local = libraryTrack(1)
        val restoredLocal = TrackItem.fromJson(local.toJson())
        assertEquals("", restoredLocal.entry.streamUrl)
        assertFalse(restoredLocal.isExternalStream)

        val external = local.copy(
            entry = local.entry.copy(streamUrl = "https://cdn.example.com/audio.m4a", local = false),
            externalStreamSource = "Streaming",
            externalVideoId = "dQw4w9WgXcQ",
        )
        val restoredExt = TrackItem.fromJson(external.toJson())
        assertEquals("https://cdn.example.com/audio.m4a", restoredExt.entry.streamUrl)
        assertTrue(restoredExt.isExternalStream)
    }

    @Test
    fun savedLibrarySongRecordPreservesLibraryIdentityWhenCatalogIsNotHydratedYet() {
        val record = SavedSongRecord(
            id = "sig:miles davis|so what",
            title = "So What",
            artist = "Miles Davis",
            album = "Kind of Blue",
            albumKey = "album:abc",
            entryKey = "channel:abc/album:abc:s01e01/writer",
            externalVideoId = "",
            externalStreamSource = null,
        )
        val track = record.toPlayableTrackItem(LibraryCatalog.Empty)
        assertFalse(track.isExternalStream)
        assertNull(track.externalStreamSource)
        assertEquals("channel:abc/album:abc:s01e01/writer", track.key)
    }

    @Test
    fun savedSuggestedSongPreservesDurationAndDiskCacheKeyIsVersionedByDuration() {
        val suggested = SuggestedSong(
            id = "short-intro-1",
            title = "Intro",
            artist = "Daft Punk",
            album = "Discovery",
            durationSecs = 10,
            previewUrl = "",
            artUrl = "https://img.example/intro.jpg",
        )
        val record = SavedSongRecord.fromSuggestedSong(suggested)
        assertNotNull(record)
        assertEquals(10, Records.durationSecs(record!!))
        val restored = SavedSongRecord.fromJson(record.toJson())
        assertNotNull(restored)
        assertEquals(10, Records.durationSecs(restored!!))
        val track10 = restored.toPlayableTrackItem(LibraryCatalog.Empty)
        assertEquals(10, track10.expectedDurationSec)

        val track60 = track10.copy(expectedDurationSec = 60)
        val key10 = AudioStreamCache.cacheKeyFor(track10)
        val key60 = AudioStreamCache.cacheKeyFor(track60)
        assertTrue("Metadata disk cache key must use versioned sig2_ prefix: $key10", key10.startsWith("sig2_"))
        assertTrue("Metadata disk cache key must include expectedDurationSec", key10 != key60)

        // Library substitution must distinguish punctuation variants ("In the Flesh?" vs "In the Flesh")
        // and preserve expectedDurationSec on matched library tracks.
        val plainEntry = Entry(
            key = "lib-flesh-plain",
            id = "album:wall:s02e08",
            title = "Pink Floyd · The Wall",
            size = 8_000_000L,
            sha256 = "sha-plain",
            local = true,
            streamUrl = "http://127.0.0.1:41234/?key=wall&blob=8",
            season = 2,
            episode = 8,
            music = MusicMeta(title = "In the Flesh", artist = "Pink Floyd"),
        )
        val wallCatalog = LibraryCatalog.build(listOf(plainEntry))
        val questionRecord = Records.withDuration(
            SavedSongRecord(
                id = "sig:pink floyd|in the flesh?",
                title = "In the Flesh?",
                artist = "Pink Floyd",
                album = "The Wall",
                externalStreamSource = "Discover",
            ),
            196,
        )
        val questionTrack = questionRecord.toPlayableTrackItem(wallCatalog)
        assertTrue("Punctuation variant must not substitute library track", questionTrack.isExternalStream)
        assertEquals(196, questionTrack.expectedDurationSec)

        val plainRecord = Records.withDuration(
            questionRecord.copy(
                id = "sig:pink floyd|in the flesh",
                title = "In the Flesh",
            ),
            255,
        )
        val plainTrack = plainRecord.toPlayableTrackItem(wallCatalog)
        assertFalse("Exact library track should match", plainTrack.isExternalStream)
        assertEquals("lib-flesh-plain", plainTrack.key)
        assertEquals(255, plainTrack.expectedDurationSec)

        // recordRecent must NOT inherit library entryKey across mismatched punctuation variants,
        // and byKey lookup must validate recording identity before substituting a library track.
        val localPlainRecent = Records.withDuration(
            SavedSongRecord(
                id = canonicalSongId("In the Flesh", "Pink Floyd"),
                title = "In the Flesh",
                artist = "Pink Floyd",
                entryKey = "lib-flesh-plain",
            ),
            255,
        )
        val streamedQuestionRecent = Records.withDuration(
            SavedSongRecord(
                id = canonicalSongId("In the Flesh?", "Pink Floyd"),
                title = "In the Flesh?",
                artist = "Pink Floyd",
                externalStreamSource = "Discover",
            ),
            196,
        )
        val afterRecents = SongCollectionReducer.recordRecent(
            listOf(localPlainRecent),
            streamedQuestionRecent,
            nowMs = 2_000L,
        )
        val recordedQ = afterRecents.first()
        assertEquals("", recordedQ.entryKey)
        assertTrue(recordedQ.toPlayableTrackItem(wallCatalog).isExternalStream)

        val staleKeyQuestion = streamedQuestionRecent.copy(
            entryKey = "lib-flesh-plain",
            externalStreamSource = null,
            externalVideoId = "",
        )
        val staleResolved = staleKeyQuestion.toPlayableTrackItem(wallCatalog)
        assertTrue(
            "Stale entryKey pointing to a different recording must not bypass identity check even when external fields are blank",
            staleResolved.isExternalStream,
        )
        assertTrue("Rejected library key must never be reused", staleResolved.key != "lib-flesh-plain")
        assertTrue(
            "Distinct punctuation variants must produce distinct canonicalSongIds for Compose keys and persistence",
            localPlainRecent.id != streamedQuestionRecent.id,
        )
        assertEquals(2, afterRecents.map { it.id }.toSet().size)
        assertEquals(2, SongCollectionReducer.decode(SongCollectionReducer.encode(afterRecents)).size)

        // Legacy folded liked JSON migrates on decode to unambiguous v2 IDs, and delimiter collisions cannot happen.
        val legacyLikedJson = """{"version":1,"items":[{"id":"sig:pink floyd|in the flesh","title":"In the Flesh?","artist":"Pink Floyd"}]}"""
        val migrated = SongCollectionReducer.decode(legacyLikedJson)
        assertEquals(1, migrated.size)
        assertEquals(canonicalSongId("In the Flesh?", "Pink Floyd"), migrated[0].id)
        assertTrue(migrated[0].id != canonicalSongId("In the Flesh", "Pink Floyd"))
        assertTrue(canonicalSongId("C", "A|B") != canonicalSongId("B|C", "A"))

        // Replaying a disambiguated recent record retrieves its #hash record and increments playCount.
        val collidingA = SavedSongRecord(id = "custom:1", title = "In the Flesh", artist = "Pink Floyd", playCount = 1)
        val collidingB = SavedSongRecord(id = "custom:1", title = "In the Flesh?", artist = "Pink Floyd", playCount = 1)
        val afterDisambig1 = SongCollectionReducer.recordRecent(listOf(collidingA), collidingB, nowMs = 3_000L)
        assertEquals(2, afterDisambig1.size)
        assertEquals(1, afterDisambig1.first().playCount)
        val afterDisambig2 = SongCollectionReducer.recordRecent(afterDisambig1, collidingB, nowMs = 4_000L)
        assertEquals(2, afterDisambig2.size)
        assertEquals(2, afterDisambig2.first().playCount)

        // Punctuation-only library titles ("?", "❤️") stay playable via both key and title bucket.
        val symEntry = plainEntry.copy(
            key = "lib-sym-q",
            id = "album:sym:s01e01",
            music = MusicMeta(title = "?", artist = "Artist"),
        )
        val symCatalog = LibraryCatalog.build(listOf(symEntry))
        val symRecord = SavedSongRecord(
            id = canonicalSongId("?", "Artist", entryKey = "lib-sym-q"),
            title = "?",
            artist = "Artist",
            entryKey = "lib-sym-q",
        )
        val symTrack = symRecord.toPlayableTrackItem(symCatalog)
        assertFalse(symTrack.isExternalStream)
        assertEquals("lib-sym-q", symTrack.key)

        // Save-state lookup must distinguish punctuation variants ("In the Flesh?" vs library "In the Flesh").
        assertEquals(
            StreamSaveState.Unsaved,
            resolveStreamSaveState(
                track = questionTrack,
                catalog = wallCatalog,
                jobs = emptyList(),
                saveJobMap = emptyMap(),
                submittingKeys = emptySet(),
                savedKeys = emptySet(),
            ),
        )
        assertEquals(
            StreamSaveState.Saved,
            resolveStreamSaveState(
                track = questionTrack.copy(title = "In the Flesh"),
                catalog = wallCatalog,
                jobs = emptyList(),
                saveJobMap = emptyMap(),
                submittingKeys = emptySet(),
                savedKeys = emptySet(),
            ),
        )

        // Featured-artist prefixes must split BEFORE feat-tail stripping so songs do not share an "artist" bucket.
        val buckets1 = Records.canonicalLibraryTitleKeys("Artist feat. Guest - Song One").toSet()
        val buckets2 = Records.canonicalLibraryTitleKeys("Artist feat. Guest - Song Two").toSet()
        assertTrue("Expected zero shared buckets, got ${buckets1.intersect(buckets2)}", buckets1.intersect(buckets2).isEmpty())

        // Solo vs featured recordings must have distinct canonicalSongIds for likes and savedKeys.
        val soloRecord = SavedSongRecord(
            id = canonicalSongId("Bad Blood", "Taylor Swift"),
            title = "Bad Blood",
            artist = "Taylor Swift",
            externalStreamSource = "Streaming",
        )
        val featRecord = SavedSongRecord(
            id = canonicalSongId("Bad Blood (feat. Kendrick Lamar)", "Taylor Swift"),
            title = "Bad Blood (feat. Kendrick Lamar)",
            artist = "Taylor Swift",
            externalStreamSource = "Streaming",
        )
        assertTrue("Solo and featured recordings must have distinct IDs", soloRecord.id != featRecord.id)
        val (likedAfterSolo, _) = SongCollectionReducer.toggleLiked(emptyList(), soloRecord)
        val (likedAfterFeat, featAdded) = SongCollectionReducer.toggleLiked(likedAfterSolo, featRecord)
        assertTrue("Liking featured version must add it instead of unliking solo version", featAdded)
        assertEquals(2, likedAfterFeat.size)
        val savedSoloKeys = streamSaveLookupKeys("ext:solo", "", "Taylor Swift", "Bad Blood")
        assertEquals(
            StreamSaveState.Unsaved,
            resolveStreamSaveState(
                track = featRecord.toPlayableTrackItem(LibraryCatalog.Empty),
                catalog = LibraryCatalog.Empty,
                jobs = emptyList(),
                saveJobMap = emptyMap(),
                submittingKeys = emptySet(),
                savedKeys = savedSoloKeys,
            ),
        )

        // Mid-playback metadata enrichment (vid:<id> -> sig:v2:...) must update in place without doubling playCount.
        val initialVidRecent = SavedSongRecord(
            id = canonicalSongId("Bad Blood", "", externalVideoId = "vidBadBlood1"),
            title = "Bad Blood",
            artist = "",
            externalVideoId = "vidBadBlood1",
            externalStreamSource = "Streaming",
        )
        val enrichedSigRecent = SavedSongRecord(
            id = canonicalSongId("Bad Blood", "Taylor Swift", externalVideoId = "vidBadBlood1"),
            title = "Bad Blood",
            artist = "Taylor Swift",
            externalVideoId = "vidBadBlood1",
            externalStreamSource = "Streaming",
        )
        val recents1 = SongCollectionReducer.recordRecent(emptyList(), initialVidRecent, nowMs = 1_000L)
        val (recents2, nextId) = Records.updateRecentMetadata(
            recents1,
            previousId = initialVidRecent.id,
            updated = enrichedSigRecent,
            nowMs = 1_500L,
        )
        assertEquals(1, recents2.size)
        assertEquals(enrichedSigRecent.id, nextId)
        assertEquals(1, recents2[0].playCount)

        // Library index must recognize verified artist suffixes ("Faint - Linkin Park (Official Audio)")
        // without creating a shared artist-only bucket.
        val faintSuffixEntry = plainEntry.copy(
            key = "lib-faint-suffix",
            id = "album:meteora:s01e07",
            music = MusicMeta(title = "Faint - Linkin Park (Official Audio)", artist = "Linkin Park"),
        )
        val faintCatalog = LibraryCatalog.build(listOf(faintSuffixEntry))
        val faintLookup = SavedSongRecord(
            id = canonicalSongId("Faint", "Linkin Park"),
            title = "Faint",
            artist = "Linkin Park",
            externalStreamSource = "Streaming",
        )
        val faintPlayable = faintLookup.toPlayableTrackItem(faintCatalog)
        assertFalse("Verified artist-suffix library entry must match via indexed bucket", faintPlayable.isExternalStream)
        assertEquals("lib-faint-suffix", faintPlayable.key)

        // Equivalent featured-credit representations must preserve liked state and deduplicate
        // after library substitution without collapsing solo/featured or swapped co-primary/featured roles.
        val featTitleId = canonicalSongId("Bad Blood (feat. Kendrick Lamar)", "Taylor Swift")
        val featArtistId = canonicalSongId("Bad Blood", "Taylor Swift, Kendrick Lamar")
        val featExplicitId = canonicalSongId("Bad Blood", "Taylor Swift feat. Kendrick Lamar")
        val soloBadBloodId = canonicalSongId("Bad Blood", "Taylor Swift")
        val reversedBadBloodId = canonicalSongId("Bad Blood (feat. Taylor Swift)", "Kendrick Lamar")
        assertEquals(featTitleId, featExplicitId)
        assertTrue(featTitleId != soloBadBloodId)
        assertTrue(featTitleId != reversedBadBloodId)
        assertTrue(
            "Co-primary vs featured role swaps (A, B feat. C vs A, C feat. B) must keep distinct canonical IDs",
            canonicalSongId("Song", "A, B feat. C") != canonicalSongId("Song", "A, C feat. B"),
        )
        val likedDuet = SavedSongRecord(
            id = featTitleId,
            title = "Bad Blood (feat. Kendrick Lamar)",
            artist = "Taylor Swift",
            externalStreamSource = "Streaming",
        )
        val substitutedDuet = SavedSongRecord(
            id = featArtistId,
            title = "Bad Blood",
            artist = "Taylor Swift, Kendrick Lamar",
            entryKey = "lib-bad-blood-duet",
        )
        val (afterLike, nowLiked) = SongCollectionReducer.toggleLiked(emptyList(), likedDuet, nowMs = 1_000L)
        assertTrue(nowLiked)
        assertTrue(Records.isLiked(afterLike, "Bad Blood", "Taylor Swift, Kendrick Lamar"))
        assertFalse(Records.isLiked(afterLike, "Bad Blood", "Taylor Swift"))
        val (afterUnlike, stillLiked) = SongCollectionReducer.toggleLiked(afterLike, substitutedDuet, nowMs = 2_000L)
        assertFalse("Unliking a library-substituted equivalent duet must remove the existing like", stillLiked)
        assertTrue(afterUnlike.isEmpty())

        // Combined artist-prefix library substitution ("Artist" / "Artist, Guest - Song") must also
        // preserve liked state and unlike without adding a duplicate.
        val likedGuest = SavedSongRecord(
            id = canonicalSongId("Song (feat. Guest)", "Artist"),
            title = "Song (feat. Guest)",
            artist = "Artist",
            externalStreamSource = "Streaming",
        )
        val subCombinedPrefix = SavedSongRecord(
            id = canonicalSongId("Artist, Guest - Song", "Artist"),
            title = "Artist, Guest - Song",
            artist = "Artist",
            entryKey = "lib-artist-guest-prefix",
        )
        val (afterGuestLike, _) = SongCollectionReducer.toggleLiked(emptyList(), likedGuest, nowMs = 1_000L)
        assertTrue(Records.isLiked(afterGuestLike, "Artist, Guest - Song", "Artist"))
        val (afterGuestUnlike, stillGuestLiked) = SongCollectionReducer.toggleLiked(afterGuestLike, subCombinedPrefix, nowMs = 2_000L)
        assertFalse(stillGuestLiked)
        assertTrue(afterGuestUnlike.isEmpty())

        // Legacy decode must merge equivalent migrated recents and preserve total playCount + newest timestamp.
        val legacyRecentsJson = """
            {"version":1,"items":[
              {"id":"sig:taylor swift|bad blood (feat. kendrick lamar)","title":"Bad Blood (feat. Kendrick Lamar)","artist":"Taylor Swift","playCount":3,"timestampMs":1000},
              {"id":"sig:taylor swift, kendrick lamar|bad blood","title":"Bad Blood","artist":"Taylor Swift, Kendrick Lamar","playCount":2,"timestampMs":2500}
            ]}
        """.trimIndent()
        val decodedRecents = SongCollectionReducer.decode(legacyRecentsJson)
        assertEquals(1, decodedRecents.size)
        assertEquals(5, decodedRecents[0].playCount)
        assertEquals(2500L, decodedRecents[0].timestampMs)

        // Stopping and restarting the same track must advance playbackInstanceId and clear playbackStarted
        // so failed attempts do not record plays until native playback starts.
        val sampleTrack = likedDuet.toPlayableTrackItem(LibraryCatalog.build(emptyList()))
        val play1 = MusicQueue.playList(MusicState(), listOf(sampleTrack), startIndex = 0, sourceLabel = "Test", nowMs = 1_000L)
        assertFalse("playList must not mark playbackStarted before player open succeeds", Records.playbackStarted(play1.state))
        val stopped = MusicQueue.stop(play1.state, nowMs = 2_000L)
        assertFalse(Records.playbackStarted(stopped))
        val play2 = MusicQueue.playList(stopped, listOf(sampleTrack), startIndex = 0, sourceLabel = "Test", nowMs = 3_000L)
        assertTrue(
            "Restarting after stop must use a new playbackInstanceId",
            Records.playbackInstanceId(play2.state) > Records.playbackInstanceId(play1.state),
        )
        assertFalse(Records.playbackStarted(play2.state))

        // Active-track and library-ownership indicators must distinguish punctuation variants ("In the Flesh" vs "In the Flesh?"),
        // and title buckets must match suffix-credited recordings ("Artist" / "Song - Artist, Guest") with ("Artist" / "Song (feat. Guest)").
        val plainOnlyCatalog = LibraryCatalog.build(listOf(plainEntry))
        assertTrue(Records.containsMatchingTrack(plainOnlyCatalog, "In the Flesh", "Pink Floyd"))
        assertFalse(Records.containsMatchingTrack(plainOnlyCatalog, "In the Flesh?", "Pink Floyd"))
        val suffixDuetEntry = plainEntry.copy(
            key = "lib-song-suffix-duet",
            id = "album:test:s01e09",
            music = MusicMeta(title = "Song - Artist, Guest", artist = "Artist"),
        )
        val suffixDuetCatalog = LibraryCatalog.build(listOf(suffixDuetEntry))
        assertTrue(Records.containsMatchingTrack(suffixDuetCatalog, "Song (feat. Guest)", "Artist"))
        val unicodeDecodeJson = """
            {"version":1,"items":[
              {"id":"sig:u1","title":"İKİ feat. V","artist":"Artist","playCount":1,"timestampMs":1000},
              {"id":"sig:u2","title":"Song - Artist, Guest","artist":"Artist","playCount":2,"timestampMs":1200},
              {"id":"sig:u3","title":"Song (feat. Guest)","artist":"Artist","playCount":3,"timestampMs":1500}
            ]}
        """.trimIndent()
        val unicodeDecoded = SongCollectionReducer.decode(unicodeDecodeJson)
        assertEquals(2, unicodeDecoded.size)
        assertEquals(5, unicodeDecoded.first { it.title.startsWith("Song") }.playCount)
        val activePlainTrack = plainOnlyCatalog.allTracks.first().toTrackItem()
        assertTrue(isMatchingExternalTrack(activePlainTrack, YtmSongItem(videoId = "other123456", title = "In the Flesh", artist = "Pink Floyd")))
        assertFalse(isMatchingExternalTrack(activePlainTrack, YtmSongItem(videoId = "other123457", title = "In the Flesh?", artist = "Pink Floyd")))
    }

    @Test
    fun audioStreamCacheEnforcesLruBudgetAndRespectsPinnedKeys() {
        val dir = Files.createTempDirectory("pt-audio-cache-lru").toFile()
        try {
            val cache = AudioStreamCache(cacheDir = dir, maxBytes = 250L, maxTrackBytes = 200L)
            val f1 = cache.putBytes("t1", ByteArray(100) { 1 })
            assertNotNull(f1)
            f1?.setLastModified(1_000L)
            cache.pin("t1")

            val f2 = cache.putBytes("t2", ByteArray(100) { 2 })
            assertNotNull(f2)
            f2?.setLastModified(2_000L)

            // Adding t3 exceeds 250 bytes: t2 (oldest unpinned) must be evicted while pinned t1 stays!
            val f3 = cache.putBytes("t3", ByteArray(100) { 3 })
            assertNotNull(f3)

            assertTrue("Pinned t1 should remain cached", cache.isCached("t1"))
            assertFalse("Oldest unpinned t2 should be evicted", cache.isCached("t2"))
            assertTrue("Newly added t3 should be cached", cache.isCached("t3"))
            assertEquals(200L, cache.totalCachedBytes())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun audioStreamCachePrefetchesRangedHttpAndLocalStreamProxyServesRanges() = runBlocking {
        val dir = Files.createTempDirectory("pt-audio-cache-http").toFile()
        val payload = ByteArray(128 * 1024) { idx -> (idx % 251).toByte() }
        val upstreamRequests = AtomicInteger(0)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                try {
                    upstreamRequests.incrementAndGet()
                    val inp = BufferedInputStream(sock.getInputStream())
                    val reqLine = readHttpLine(inp) ?: continue
                    var rangeHdr: String? = null
                    while (true) {
                        val line = readHttpLine(inp) ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Range:", ignoreCase = true)) {
                            rangeHdr = line.substringAfter(':').trim()
                        }
                    }
                    val total = payload.size.toLong()
                    val parsed = LocalStreamProxy.parseRangeHeader(rangeHdr, total)
                    val out = sock.getOutputStream()
                    if (reqLine.startsWith("GET ") && parsed != null) {
                        val (s, e) = parsed
                        val len = (e - s + 1L).toInt()
                        val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                            "Content-Type: audio/mp4\r\n" +
                            "Content-Range: bytes $s-$e/$total\r\n" +
                            "Content-Length: $len\r\n" +
                            "Connection: close\r\n\r\n"
                        out.write(hdr.toByteArray(Charsets.US_ASCII))
                        out.write(payload, s.toInt(), len)
                        out.flush()
                    }
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        serverThread.isDaemon = true
        serverThread.start()

        try {
            val baseUrl = "http://127.0.0.1:${server.localPort}/song.m4a"

            // 1. Live LocalStreamProxy serves first GET in a single upstream request (no throwaway probe).
            val proxyLiveUrl = LocalStreamProxy.register(baseUrl, "TestAgent/1.0")
            val liveConn = (URL(proxyLiveUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Range", "bytes=0-4095")
            }
            assertEquals(206, liveConn.responseCode)
            val firstSlice = liveConn.inputStream.use { it.readBytes() }
            liveConn.disconnect()
            assertEquals(4096, firstSlice.size)
            assertArrayEquals(payload.copyOfRange(0, 4096), firstSlice)
            assertEquals("First GET must use 1 upstream round-trip without throwaway probe", 1, upstreamRequests.get())

            // 2. AudioStreamCache downloads atomically and LocalStreamProxy serves local file ranges with 0 upstream hits.
            val cache = AudioStreamCache(cacheDir = dir)
            val cachedFile = cache.prefetch("yt_test1234567", baseUrl, "TestAgent/1.0")
            assertNotNull(cachedFile)
            assertEquals(payload.size.toLong(), cachedFile?.length())
            val reqsAfterPrefetch = upstreamRequests.get()

            val localProxyUrl = LocalStreamProxy.registerFile(cachedFile ?: File(""))
            val localConn = (URL(localProxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Range", "bytes=1024-2047")
            }
            assertEquals(206, localConn.responseCode)
            val rangeBytes = localConn.inputStream.use { it.readBytes() }
            localConn.disconnect()
            assertArrayEquals(payload.copyOfRange(1024, 2048), rangeBytes)
            assertEquals("Serving cached local file must make zero upstream requests", reqsAfterPrefetch, upstreamRequests.get())
        } finally {
            runCatching { server.close() }
            dir.deleteRecursively()
        }
    }

    @Test
    fun localStreamProxyResolvePlayerUrlHandlesHttpsAndPassthrough() {
        val proxied = LocalStreamProxy.resolvePlayerUrl("  https://cdn.example.com/movie.mkv  ")
        assertTrue("https:// URL must route through LocalStreamProxy: $proxied", proxied.startsWith("http://127.0.0.1:"))
        assertTrue("Proxied URL must have /s/ token path: $proxied", proxied.contains("/s/"))

        assertEquals(
            "http://127.0.0.1:41234/local.mp4",
            LocalStreamProxy.resolvePlayerUrl("  http://127.0.0.1:41234/local.mp4  "),
        )
        assertEquals(
            "/storage/emulated/0/video.mp4",
            LocalStreamProxy.resolvePlayerUrl("  /storage/emulated/0/video.mp4 "),
        )
    }

    @Test
    fun localStreamProxyNeverEmits206WhenUpstreamReturns200() {
        val payload = ByteArray(16 * 1024) { idx -> (idx % 199).toByte() }
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                try {
                    val inp = BufferedInputStream(sock.getInputStream())
                    val reqLine = readHttpLine(inp) ?: continue
                    while (true) {
                        val line = readHttpLine(inp) ?: break
                        if (line.isEmpty()) break
                    }
                    if (reqLine.startsWith("GET ")) {
                        val out = sock.getOutputStream()
                        val hdr = "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: video/mp4\r\n" +
                            "Content-Length: ${payload.size}\r\n" +
                            "Connection: close\r\n\r\n"
                        out.write(hdr.toByteArray(Charsets.US_ASCII))
                        out.write(payload)
                        out.flush()
                    }
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        serverThread.isDaemon = true
        serverThread.start()

        try {
            val proxyUrl = LocalStreamProxy.register("http://127.0.0.1:${server.localPort}/nonrange.mp4")

            // First GET with Range: bytes=0-4095 learns total from 200 Content-Length and must return 200 OK (not 206).
            val conn1 = (URL(proxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Range", "bytes=0-4095")
            }
            assertEquals(200, conn1.responseCode)
            assertNull("200 OK response must not emit Content-Range", conn1.getHeaderField("Content-Range"))
            val body1 = conn1.inputStream.use { it.readBytes() }
            conn1.disconnect()
            assertArrayEquals(payload, body1)

            // Second GET with Range: bytes=0-4095 goes through serveSingleSpan (total already known); must still emit 200 OK, not 206.
            val conn2 = (URL(proxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Range", "bytes=0-4095")
            }
            assertEquals(200, conn2.responseCode)
            assertNull("serveSingleSpan must not emit Content-Range on upstream 200", conn2.getHeaderField("Content-Range"))
            val body2 = conn2.inputStream.use { it.readBytes() }
            conn2.disconnect()
            assertArrayEquals(payload, body2)

            // Ranged GET at start > 0 when upstream ignores Range (200 OK from byte 0) must fail with 502, never 206.
            val conn3 = (URL(proxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Range", "bytes=4096-8191")
            }
            assertEquals(502, conn3.responseCode)
            conn3.disconnect()
        } finally {
            runCatching { server.close() }
        }
    }

    @Test
    fun localStreamProxyStreamsOverOneMiBNonRangedPassthroughWithoutTruncation() {
        val totalSize = 1_536 * 1024 // 1.5 MiB (> 1 MiB UPSTREAM_CHUNK_BYTES)
        val payload = ByteArray(totalSize) { idx -> ((idx * 7) % 251).toByte() }
        val upstreamHits = AtomicInteger(0)
        val sawRangeHeader = java.util.concurrent.atomic.AtomicBoolean(false)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                try {
                    upstreamHits.incrementAndGet()
                    val inp = BufferedInputStream(sock.getInputStream())
                    val reqLine = readHttpLine(inp) ?: continue
                    while (true) {
                        val line = readHttpLine(inp) ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Range:", ignoreCase = true)) {
                            sawRangeHeader.set(true)
                        }
                    }
                    if (reqLine.startsWith("GET ")) {
                        val out = sock.getOutputStream()
                        val hdr = "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: video/x-matroska\r\n" +
                            "Accept-Ranges: bytes\r\n" +
                            "Content-Length: ${payload.size}\r\n" +
                            "Connection: close\r\n\r\n"
                        out.write(hdr.toByteArray(Charsets.US_ASCII))
                        out.write(payload)
                        out.flush()
                    }
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        serverThread.isDaemon = true
        serverThread.start()

        try {
            val proxyUrl = LocalStreamProxy.register("http://127.0.0.1:${server.localPort}/large.mkv")
            val conn = (URL(proxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
            }
            assertEquals(200, conn.responseCode)
            val received = conn.inputStream.use { it.readBytes() }
            conn.disconnect()
            assertEquals(totalSize, received.size)
            assertArrayEquals(payload, received)
            assertEquals("Non-ranged passthrough must make 1 upstream request", 1, upstreamHits.get())
            assertFalse("Non-ranged passthrough must not inject Range header", sawRangeHeader.get())
        } finally {
            runCatching { server.close() }
        }
    }

    @Test
    fun localStreamProxyFollowsExplicitRedirectsWithinHopLimit() {
        val payload = ByteArray(8192) { idx -> (idx % 173).toByte() }
        val targetServer = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val redirectServer = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))

        val targetThread = Thread {
            while (!targetServer.isClosed) {
                val sock = runCatching { targetServer.accept() }.getOrNull() ?: break
                try {
                    val inp = BufferedInputStream(sock.getInputStream())
                    val reqLine = readHttpLine(inp) ?: continue
                    var rangeHdr: String? = null
                    while (true) {
                        val line = readHttpLine(inp) ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Range:", ignoreCase = true)) {
                            rangeHdr = line.substringAfter(':').trim()
                        }
                    }
                    val parsed = LocalStreamProxy.parseRangeHeader(rangeHdr, payload.size.toLong())
                    val out = sock.getOutputStream()
                    if (reqLine.startsWith("GET ") && parsed != null) {
                        val (s, e) = parsed
                        val len = (e - s + 1L).toInt()
                        val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                            "Content-Type: audio/mp4\r\n" +
                            "Content-Range: bytes $s-$e/${payload.size}\r\n" +
                            "Content-Length: $len\r\n" +
                            "Connection: close\r\n\r\n"
                        out.write(hdr.toByteArray(Charsets.US_ASCII))
                        out.write(payload, s.toInt(), len)
                        out.flush()
                    }
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        targetThread.isDaemon = true
        targetThread.start()

        val redirectThread = Thread {
            while (!redirectServer.isClosed) {
                val sock = runCatching { redirectServer.accept() }.getOrNull() ?: break
                try {
                    val inp = BufferedInputStream(sock.getInputStream())
                    val reqLine = readHttpLine(inp) ?: continue
                    while (true) {
                        val line = readHttpLine(inp) ?: break
                        if (line.isEmpty()) break
                    }
                    val path = reqLine.split(' ').getOrNull(1).orEmpty()
                    val out = sock.getOutputStream()
                    val location = when {
                        path.startsWith("/loop") -> "http://127.0.0.1:${redirectServer.localPort}/loop"
                        path.startsWith("/badscheme") -> "file:///etc/passwd"
                        else -> "http://127.0.0.1:${targetServer.localPort}/final.m4a"
                    }
                    val status = if (path.startsWith("/307")) "307 Temporary Redirect" else "302 Found"
                    val hdr = "HTTP/1.1 $status\r\nLocation: $location\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    out.write(hdr.toByteArray(Charsets.US_ASCII))
                    out.flush()
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        redirectThread.isDaemon = true
        redirectThread.start()

        try {
            val proxyUrl = LocalStreamProxy.register("http://127.0.0.1:${redirectServer.localPort}/307")
            val conn = (URL(proxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Range", "bytes=0-1023")
            }
            assertEquals(206, conn.responseCode)
            val slice = conn.inputStream.use { it.readBytes() }
            conn.disconnect()
            assertArrayEquals(payload.copyOfRange(0, 1024), slice)

            val loopProxyUrl = LocalStreamProxy.register("http://127.0.0.1:${redirectServer.localPort}/loop")
            val loopConn = (URL(loopProxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
            }
            assertEquals(502, loopConn.responseCode)
            loopConn.disconnect()

            val badSchemeProxyUrl = LocalStreamProxy.register("http://127.0.0.1:${redirectServer.localPort}/badscheme")
            val badSchemeConn = (URL(badSchemeProxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
            }
            assertEquals(502, badSchemeConn.responseCode)
            badSchemeConn.disconnect()
        } finally {
            runCatching { redirectServer.close() }
            runCatching { targetServer.close() }
        }
    }

    @Test
    fun localStreamProxyHeadUsesSeededContentLengthWithZeroUpstreamProbe() {
        val payload = ByteArray(16 * 1024) { idx -> (idx % 233).toByte() }
        val upstreamRequests = AtomicInteger(0)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                try {
                    upstreamRequests.incrementAndGet()
                    val inp = BufferedInputStream(sock.getInputStream())
                    val reqLine = readHttpLine(inp) ?: continue
                    var rangeHdr: String? = null
                    while (true) {
                        val line = readHttpLine(inp) ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Range:", ignoreCase = true)) {
                            rangeHdr = line.substringAfter(':').trim()
                        }
                    }
                    val out = sock.getOutputStream()
                    val path = reqLine.split(' ').getOrNull(1).orEmpty()
                    if (path.startsWith("/forbidden")) {
                        out.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
                        out.flush()
                        continue
                    }
                    val parsed = LocalStreamProxy.parseRangeHeader(rangeHdr, payload.size.toLong())
                    if (reqLine.startsWith("GET ") && parsed != null) {
                        val (s, e) = parsed
                        val len = (e - s + 1L).toInt()
                        val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                            "Content-Type: audio/webm\r\n" +
                            "Content-Range: bytes $s-$e/${payload.size}\r\n" +
                            "Content-Length: $len\r\n" +
                            "Connection: close\r\n\r\n"
                        out.write(hdr.toByteArray(Charsets.US_ASCII))
                        out.write(payload, s.toInt(), len)
                        out.flush()
                    }
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        serverThread.isDaemon = true
        serverThread.start()

        try {
            val proxyUrl = LocalStreamProxy.register(
                httpsUrl = "http://127.0.0.1:${server.localPort}/opus.webm",
                userAgent = "TestAgent/1.0",
                contentLength = payload.size.toLong(),
                contentType = "audio/webm",
            )
            // HEAD must resolve locally with zero upstream requests when contentLength was seeded.
            val headConn = (URL(proxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "HEAD"
            }
            assertEquals(200, headConn.responseCode)
            assertEquals(payload.size.toLong(), headConn.contentLengthLong)
            assertEquals("audio/webm", headConn.contentType)
            assertEquals("bytes", headConn.getHeaderField("Accept-Ranges"))
            headConn.disconnect()
            assertEquals("HEAD with seeded contentLength must make 0 upstream hits", 0, upstreamRequests.get())

            // First ranged GET makes exactly 1 upstream request and streams the bytes cleanly.
            val getConn = (URL(proxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Range", "bytes=0-4095")
            }
            assertEquals(206, getConn.responseCode)
            val slice = getConn.inputStream.use { it.readBytes() }
            getConn.disconnect()
            assertArrayEquals(payload.copyOfRange(0, 4096), slice)
            assertEquals("First ranged GET must make 1 upstream hit", 1, upstreamRequests.get())

            // Seeded target whose upstream returns 403 on GET must propagate 403 (not generic 502).
            val blockedProxyUrl = LocalStreamProxy.register(
                httpsUrl = "http://127.0.0.1:${server.localPort}/forbidden.webm",
                userAgent = "TestAgent/1.0",
                contentLength = payload.size.toLong(),
                contentType = "audio/webm",
            )
            val blockedConn = (URL(blockedProxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Range", "bytes=0-1023")
            }
            assertEquals(403, blockedConn.responseCode)
            blockedConn.disconnect()
        } finally {
            runCatching { server.close() }
        }
    }

    private fun readHttpLine(inp: BufferedInputStream): String? {
        val sb = StringBuilder()
        var prev = -1
        while (true) {
            val b = inp.read()
            if (b == -1) return if (sb.isEmpty()) null else sb.toString()
            if (b == '\n'.code) {
                if (prev == '\r'.code && sb.isNotEmpty()) sb.setLength(sb.length - 1)
                return sb.toString()
            }
            sb.append(b.toChar())
            prev = b
        }
    }

    // Loaded by name: CI proof runs this file against the base revision, where only an assertion failure proves the bug.
    private object ByName {
        fun type(name: String): Class<*> =
            runCatching { Class.forName(name) }.getOrNull().also { assertNotNull("$name exists", it) }!!

        fun call(type: Class<*>, target: Any?, name: String, vararg args: Any?): Any? {
            val method = type.declaredMethods.firstOrNull {
                !it.isSynthetic && it.parameterCount == args.size && (it.name == name || it.name.startsWith("$name$"))
            }
            assertNotNull("${type.simpleName}.$name exists", method)
            method!!.isAccessible = true
            return try {
                method.invoke(target, *args)
            } catch (e: java.lang.reflect.InvocationTargetException) {
                throw e.targetException
            }
        }

        fun call(target: Any, name: String, vararg args: Any?): Any? = call(target.javaClass, target, name, *args)

        fun get(target: Any, property: String): Any? = call(target, "get" + property.replaceFirstChar { it.uppercase() })
    }

    private object Records {
        fun durationSecs(record: SavedSongRecord): Int = ByName.get(record, "durationSecs") as Int

        fun withDuration(record: SavedSongRecord, durationSecs: Int): SavedSongRecord {
            val field = runCatching { SavedSongRecord::class.java.getDeclaredField("durationSecs") }.getOrNull()
            assertNotNull("SavedSongRecord.durationSecs exists", field)
            return record.copy().also {
                field!!.isAccessible = true
                field.setInt(it, durationSecs)
            }
        }

        @Suppress("UNCHECKED_CAST")
        fun canonicalLibraryTitleKeys(rawTitle: String, artist: String = ""): List<String> =
            ByName.call(ByName.type("com.peartube.app.LibraryCatalogKt"), null, "canonicalLibraryTitleKeys", rawTitle, artist)
                as List<String>

        @Suppress("UNCHECKED_CAST")
        fun updateRecentMetadata(
            current: List<SavedSongRecord>,
            previousId: String,
            updated: SavedSongRecord,
            nowMs: Long,
            maxItems: Int = 36,
        ): Pair<List<SavedSongRecord>, String> = ByName.call(
            SongCollectionReducer, "updateRecentMetadata", current, previousId, updated, nowMs, maxItems,
        ) as Pair<List<SavedSongRecord>, String>

        fun isLiked(likedSongs: List<SavedSongRecord>, title: String, artist: String): Boolean =
            ByName.call(SongCollectionReducer, "isLiked", likedSongs, title, artist, "", "") as Boolean

        fun playbackStarted(state: MusicState): Boolean = ByName.get(state, "playbackStarted") as Boolean

        fun playbackInstanceId(state: MusicState): Long = ByName.get(state, "playbackInstanceId") as Long

        fun containsMatchingTrack(catalog: LibraryCatalog, title: String, artist: String): Boolean =
            ByName.call(catalog, "containsMatchingTrack", title, artist) as Boolean
    }
}
