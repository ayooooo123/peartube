package com.peartube.app

import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import java.nio.file.Files

class AudioStreamBalancerTest {

    @After
    fun tearDown() {
        AudioStreamBalancer.clearCooldowns()
    }

    @Test
    fun cleanTitleSplitsOnExactlyUnicodeWhiteSpace() {
        // The JVM still accepts (?U), so it is the reference here; Android's ICU rejects it at runtime.
        val reference = Regex("""(?U)\s""")
        for (code in 0..0xFFFF) {
            val c = code.toChar()
            if (c == '(' || c == '[' || c.isSurrogate()) continue
            val expected = if (reference.matches(c.toString())) "a b" else "a${c}${c}b"
            assertEquals("U+%04X".format(code), expected, TrackMatchVerifier.cleanTitleForQuery("a${c}${c}b "))
        }
    }

    @Test
    fun isMatchingExternalTrackDoesNotMatchAllEmptyVideoIdAlbumTracks() {
        val current = TrackItem(
            entry = Entry(
                key = "ext:itunes:1",
                id = "ext:itunes:1",
                title = "Paper Planes II: 1903",
                size = 0L,
                sha256 = "",
                local = false,
                streamUrl = "",
            ),
            title = "Paper Planes II: 1903",
            artist = "Mike Linden",
            album = "Bubble & Squeak",
            albumKey = "",
            hue = 0,
            seed = 1L,
            trackNo = "04",
            disc = 1,
            track = 4,
            externalVideoId = "",
        )
        val sameTrack = YtmSongItem(videoId = "", title = "Paper Planes II: 1903", artist = "Mike Linden")
        val otherTrack = YtmSongItem(videoId = "", title = "Paper Planes I: Kites", artist = "Mike Linden")
        val thirdTrack = YtmSongItem(videoId = "", title = "Bubble & Squeak", artist = "Mike Linden")

        assertTrue(isMatchingExternalTrack(current, sameTrack, fallbackArtist = "Mike Linden"))
        assertFalse(isMatchingExternalTrack(current, otherTrack, fallbackArtist = "Mike Linden"))
        assertFalse(isMatchingExternalTrack(current, thirdTrack, fallbackArtist = "Mike Linden"))
    }

    @Test
    fun userSelectedTrackNeverAutoSkipsOnInitialStart() {
        assertFalse(
            ExternalStreamRetryPolicy.shouldAutoSkip(
                isExternalStream = true,
                autoSkipDepth = 0,
                upNextCount = 12,
                resolveElapsedMs = 300L,
                isInitialStart = true,
                isUserSelectedTrack = true,
            ),
        )
    }

    @Test
    fun circuitBreakerCoolsDownBotBlockedYouTubeAndHomeRelay() {
        val t0 = 1_000_000L
        assertTrue(AudioStreamBalancer.isAvailable(AudioStreamSource.YOUTUBE, t0))
        assertFalse(AudioStreamBalancer.isYouTubeBotBlocked(t0))

        AudioStreamBalancer.recordBotBlocked(AudioStreamSource.YOUTUBE, nowMs = t0)
        assertFalse(AudioStreamBalancer.isAvailable(AudioStreamSource.YOUTUBE, t0 + 1_000L))
        assertTrue(AudioStreamBalancer.isYouTubeBotBlocked(t0 + 1_000L))
        assertTrue(
            AudioStreamBalancer.isAvailable(
                AudioStreamSource.YOUTUBE,
                t0 + AudioStreamBalancer.YT_BOT_COOLDOWN_MS + 1L,
            ),
        )

        // Home Relay enters cooldown immediately on unavailability and recovers after cooldown.
        AudioStreamBalancer.recordFailure(AudioStreamSource.HOME_RELAY, nowMs = t0)
        assertFalse(AudioStreamBalancer.isAvailable(AudioStreamSource.HOME_RELAY, t0 + 1_000L))
        assertTrue(
            AudioStreamBalancer.isAvailable(
                AudioStreamSource.HOME_RELAY,
                t0 + AudioStreamBalancer.HOME_RELAY_UNAVAILABLE_COOLDOWN_MS + 1L,
            ),
        )
    }

    @Test
    fun trackMatchVerifierRejectsStemsRemixesMashupsAndCovers() {
        // Must reject unrelated drum solo and M.I.A. for Mike Linden - Paper Planes II: 1903.
        assertFalse(
            Identity.isStrongMatch(
                targetArtist = "Mike Linden",
                targetTitle = "Paper Planes II: 1903",
                candArtist = "JPBouvet",
                candTitle = "JP Bouvet - 7/8 Drum Solo from Mike Linden's \"Bubble & Squeak\"",
                candDurationSec = 180,
            ),
        )
        assertFalse(
            Identity.isStrongMatch(
                targetArtist = "Mike Linden",
                targetTitle = "Paper Planes II: 1903",
                candArtist = "M.I.A.",
                candTitle = "M.I.A. - Paper Planes (Official Video)",
                candDurationSec = 205,
            ),
        )
        // Must reject Bandcamp clicktrack stems, hyphenated re-mixes, and mashup beat edits.
        assertFalse(
            Identity.isStrongMatch(
                targetArtist = "Arctic Monkeys",
                targetTitle = "R U Mine?",
                candArtist = "Arctic Monkeys (First to Eleven Stems)",
                candTitle = "R U Mine - Mix Stems Clicktrack",
                candDurationSec = 218,
                expectedDurationSec = 201,
            ),
        )
        assertFalse(
            Identity.isStrongMatch(
                targetArtist = "Rammstein",
                targetTitle = "Ich Will",
                candArtist = "Alex Santana / Rammstein",
                candTitle = "Ich Will (Down Re-mix)",
                candDurationSec = 236,
                expectedDurationSec = 217,
            ),
        )
        assertFalse(
            Identity.isStrongMatch(
                targetArtist = "Linkin Park",
                targetTitle = "Faint",
                candArtist = "DIGANTA",
                candTitle = "Faint (Linkin Park) x Sinais (Bianca Oblivion & ONHELL) - POLAR BEAT EDIT",
                candDurationSec = 158,
                expectedDurationSec = 162,
            ),
        )
        // Must accept authentic uploads matching artist + title.
        assertTrue(
            Identity.isStrongMatch(
                targetArtist = "System of a Down",
                targetTitle = "Chop Suey!",
                candArtist = "System of a Down",
                candTitle = "System of a down - Chop Suey",
                candDurationSec = 212,
            ),
        )
        assertTrue(
            Identity.isStrongMatch(
                targetArtist = "Arctic Monkeys",
                targetTitle = "R U Mine?",
                candArtist = "Arctic Monkeys",
                candTitle = "R U Mine?",
                candDurationSec = 201,
                expectedDurationSec = 201,
            ),
        )
        // Must reject covers/remixes unless requested.
        assertFalse(
            Identity.isStrongMatch(
                targetArtist = "Daft Punk",
                targetTitle = "One More Time",
                candArtist = "Sury Have Dubz",
                candTitle = "Daft Punk - One More Time (Sury Have Dubz Remix)",
                candDurationSec = 332,
            ),
        )
    }

    @Test
    fun localStreamProxyHeadReturnsUpstreamErrorInsteadOf200WithoutContentLength() {
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val t = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                try {
                    val inp = BufferedInputStream(sock.getInputStream())
                    while (true) {
                        val b = inp.read()
                        if (b == -1) break
                        if (b == '\n'.code) {
                            // Drain until blank line handled simply by reading request headers
                            break
                        }
                    }
                    val out = sock.getOutputStream()
                    out.write(
                        "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .toByteArray(Charsets.US_ASCII),
                    )
                    out.flush()
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        t.isDaemon = true
        t.start()
        try {
            val proxyUrl = LocalStreamProxy.register("http://127.0.0.1:${server.localPort}/blocked.m4a")
            val conn = (URL(proxyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "HEAD"
            }
            assertEquals(403, conn.responseCode)
            conn.disconnect()
        } finally {
            runCatching { server.close() }
        }
    }

    @Test
    fun hlsVodPlaylistParserAndCacheAssembleFmp4SegmentsInOrder() = runBlocking {
        val initBytes = "FTYP_INIT_DATA_".toByteArray(Charsets.US_ASCII)
        val seg0Bytes = "MOOF_SEG_0_AUDIO_".toByteArray(Charsets.US_ASCII)
        val seg1Bytes = "MOOF_SEG_1_AUDIO_END".toByteArray(Charsets.US_ASCII)
        val expected = initBytes + seg0Bytes + seg1Bytes

        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val t = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                try {
                    val inp = BufferedInputStream(sock.getInputStream())
                    val sb = StringBuilder()
                    while (true) {
                        val c = inp.read()
                        if (c == -1 || c == '\n'.code) break
                        if (c != '\r'.code) sb.append(c.toChar())
                    }
                    val path = sb.toString().split(' ').getOrNull(1).orEmpty()
                    val body: ByteArray = when (path) {
                        "/track/index.m3u8" -> (
                            "#EXTM3U\n" +
                                "#EXT-X-VERSION:7\n" +
                                "#EXT-X-PLAYLIST-TYPE:VOD\n" +
                                "#EXT-X-MAP:URI=\"init.mp4\"\n" +
                                "#EXTINF:10.0,\n" +
                                "seg0.m4s\n" +
                                "#EXTINF:10.0,\n" +
                                "seg1.m4s\n" +
                                "#EXT-X-ENDLIST\n"
                            ).toByteArray(Charsets.UTF_8)
                        "/track/init.mp4" -> initBytes
                        "/track/seg0.m4s" -> seg0Bytes
                        "/track/seg1.m4s" -> seg1Bytes
                        else -> ByteArray(0)
                    }
                    val status = if (body.isNotEmpty()) "200 OK" else "404 Not Found"
                    val out = sock.getOutputStream()
                    out.write(
                        ("HTTP/1.1 $status\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n")
                            .toByteArray(Charsets.US_ASCII),
                    )
                    out.write(body)
                    out.flush()
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        t.isDaemon = true
        t.start()

        val tempDir: File = Files.createTempDirectory("hls-cache-test").toFile()
        try {
            val playlistUrl = "http://127.0.0.1:${server.localPort}/track/index.m3u8"
            val parsed = AudioStreamCache.parseHlsVodAudioPlaylist(
                "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:10,\nseg0.m4s\n",
                playlistUrl,
            )
            assertEquals(
                listOf(
                    "http://127.0.0.1:${server.localPort}/track/init.mp4",
                    "http://127.0.0.1:${server.localPort}/track/seg0.m4s",
                ),
                parsed,
            )
            // Encrypted and byte-range playlists must be rejected cleanly.
            assertTrue(
                AudioStreamCache.parseHlsVodAudioPlaylist(
                    "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k.key\"\nseg0.ts\n",
                    playlistUrl,
                ).isEmpty(),
            )
            assertTrue(
                AudioStreamCache.parseHlsVodAudioPlaylist(
                    "#EXTM3U\n#EXTINF:10,\n#EXT-X-BYTERANGE:1024@0\nmedia.m4a\n#EXT-X-ENDLIST\n",
                    playlistUrl,
                ).isEmpty(),
            )
            assertTrue(
                AudioStreamCache.parseHlsVodAudioPlaylist(
                    "#EXTM3U\n#EXT-X-MAP:URI=\"media.m4a\",BYTERANGE=\"512@0\"\n#EXTINF:10,\nmedia.m4a\n#EXT-X-ENDLIST\n",
                    playlistUrl,
                ).isEmpty(),
            )

            val cache = AudioStreamCache(tempDir)
            val file = cache.prefetchHlsAudio("sc_hls_test", playlistUrl)
            assertNotNull(file)
            assertArrayEquals(expected, file!!.readBytes())
        } finally {
            runCatching { server.close() }
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun prefetchHlsAudioResolvesMasterManifestAudioRenditionBeforeFetchingSegments() = runBlocking {
        // RFC 8216 packed HLS AAC segments begin with a 10-byte ID3v2 header + payload before ADTS.
        val id3PayloadLen = 16
        val id3Header = byteArrayOf(
            'I'.code.toByte(), 'D'.code.toByte(), '3'.code.toByte(),
            4, 0, 0,
            0, 0, 0, id3PayloadLen.toByte(),
        )
        val id3Body = ByteArray(id3PayloadLen) { 0x20 }
        val adtsBody = ByteArray(1024) { (it % 251).toByte() }.apply {
            this[0] = 0xFF.toByte()
            this[1] = 0xF1.toByte()
        }
        val seg0 = id3Header + id3Body + adtsBody
        val seg1 = ByteArray(768) { ((it * 5) % 251).toByte() }
        val expected = seg0 + seg1
        val masterM3u8 = """
            #EXTM3U
            #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="234",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"
            #EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="234"
            video/index.m3u8
        """.trimIndent().toByteArray(Charsets.UTF_8)
        val audioM3u8 = """
            #EXTM3U
            #EXT-X-VERSION:3
            #EXT-X-TARGETDURATION:10
            #EXT-X-MEDIA-SEQUENCE:0
            #EXTINF:10.0,
            seg0.aac
            #EXTINF:8.0,
            seg1.aac
            #EXT-X-ENDLIST
        """.trimIndent().toByteArray(Charsets.UTF_8)

        val server = ServerSocket(0)
        val t = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                try {
                    val reader = sock.getInputStream().bufferedReader(Charsets.US_ASCII)
                    val reqLine = reader.readLine() ?: continue
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val path = reqLine.split(' ').getOrNull(1).orEmpty()
                    val body = when (path) {
                        "/yt/master.m3u8" -> masterM3u8
                        "/yt/audio/index.m3u8" -> audioM3u8
                        "/yt/audio/seg0.aac" -> seg0
                        "/yt/audio/seg1.aac" -> seg1
                        else -> ByteArray(0)
                    }
                    val status = if (body.isNotEmpty()) "200 OK" else "404 Not Found"
                    val out = sock.getOutputStream()
                    out.write(
                        ("HTTP/1.1 $status\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n")
                            .toByteArray(Charsets.US_ASCII),
                    )
                    out.write(body)
                    out.flush()
                } finally {
                    runCatching { sock.close() }
                }
            }
        }
        t.isDaemon = true
        t.start()

        val tempDir: File = Files.createTempDirectory("hls-master-cache-test").toFile()
        try {
            val masterUrl = "http://127.0.0.1:${server.localPort}/yt/master.m3u8"
            val audioUrl = "http://127.0.0.1:${server.localPort}/yt/audio/index.m3u8"
            val masterText = masterM3u8.toString(Charsets.UTF_8)
            val audioText = audioM3u8.toString(Charsets.UTF_8)
            assertEquals(
                audioUrl,
                Cache.resolveHlsMasterAudioPlaylistUrl(masterText, masterUrl),
            )
            // Media playlists with #EXT-X-MEDIA-SEQUENCE must NOT be mistaken for master manifests.
            assertEquals(null, Cache.resolveHlsMasterAudioPlaylistUrl(audioText, audioUrl))
            assertEquals(2, AudioStreamCache.parseHlsVodAudioPlaylist(audioText, audioUrl).size)
            // Master manifests must never be parsed as raw media segments.
            assertTrue(AudioStreamCache.parseHlsVodAudioPlaylist(masterText, masterUrl).isEmpty())

            val cache = AudioStreamCache(tempDir)
            val file = cache.prefetchHlsAudio("yt_hls_master_test", masterUrl)
            assertNotNull(file)
            assertArrayEquals(expected, file!!.readBytes())
            // Assembled segments must be served with their sniffed media type, never a playlist MIME.
            val cachedFile = cache.getCachedFile("yt_hls_master_test")
            assertNotNull(cachedFile)
            val sniffedType = Cache.sniffAssembledMediaContentType(
                cachedFile!!,
                "application/vnd.apple.mpegurl",
            )
            assertEquals("audio/aac", sniffedType)
            val proxyUrl = LocalStreamProxy.registerFile(cachedFile, sniffedType)
            val conn = (java.net.URL(proxyUrl).openConnection() as java.net.HttpURLConnection).apply {
                connectTimeout = 3000
                readTimeout = 3000
            }
            try {
                assertEquals(200, conn.responseCode)
                assertEquals("audio/aac", conn.contentType)
                assertArrayEquals(expected, conn.inputStream.readBytes())
            } finally {
                conn.disconnect()
            }
            val unknownFile = File(tempDir, "unknown.audio").apply { writeBytes(ByteArray(16) { 1 }) }
            assertEquals(
                "audio/mp4",
                Cache.sniffAssembledMediaContentType(unknownFile, "application/vnd.apple.mpegurl"),
            )
        } finally {
            runCatching { server.close() }
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun parseDiscoverAudioOutcomeMapsYouTubeAndRejectsDisabledThirdPartyFallbacks() {
        val ytPayload = org.json.JSONObject()
            .put("source", "youtube")
            .put("streamUrl", "https://rr1.googlevideo.com/videoplayback?itag=251&cpn=AbCdEfGh12345678")
            .put("watchUrl", "https://www.youtube.com/watch?v=VQH8ZTgna3Q")
            .put("videoId", "VQH8ZTgna3Q")
            .put("durationMs", 201000L)
            .put("userAgent", YT_VISIONOS_USER_AGENT)
            .put("contentType", "audio/webm")
            .put("contentLength", 3200000L)
            .put("isHls", false)
            .put("networkBlocked", false)

        val ytOutcome = ExternalDiscoveryApi.parseDiscoverAudioOutcome(ytPayload)
        assertNotNull(ytOutcome.stream)
        assertEquals("youtube", ytOutcome.stream?.source)
        assertEquals("audio/webm", ytOutcome.stream?.contentType)
        assertEquals(3200000L, ytOutcome.stream?.contentLength)
        assertEquals(201000L, ytOutcome.stream?.durationMs)

        for (disabled in listOf("bandcamp", "soundcloud", "audius", "odysee")) {
            val badPayload = org.json.JSONObject()
                .put("source", disabled)
                .put("streamUrl", "https://example.test/$disabled.mp3")
                .put("contentType", "audio/mpeg")
            val rejected = ExternalDiscoveryApi.parseDiscoverAudioOutcome(badPayload)
            assertEquals("Expected $disabled fallback to be rejected", null, rejected.stream)
        }
    }

    @Test
    fun prefetchParallelReassemblesMultiRangeMp3ByteForByte() = runBlocking {
        val totalSize = 1_500_000
        val payload = ByteArray(totalSize) { idx -> ((idx * 31 + 17) and 0xFF).toByte() }
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val t = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    try {
                        val inp = BufferedInputStream(sock.getInputStream())
                        var rangeHdr: String? = null
                        while (true) {
                            val sb = StringBuilder()
                            var prev = -1
                            while (true) {
                                val b = inp.read()
                                if (b == -1) break
                                if (b == '\n'.code) {
                                    if (prev == '\r'.code && sb.isNotEmpty()) sb.setLength(sb.length - 1)
                                    break
                                }
                                sb.append(b.toChar())
                                prev = b
                            }
                            val line = sb.toString()
                            if (line.isEmpty()) break
                            if (line.startsWith("Range:", ignoreCase = true)) {
                                rangeHdr = line.substringAfter(':').trim()
                            }
                        }
                        val parsed = LocalStreamProxy.parseRangeHeader(rangeHdr, payload.size.toLong())
                        val out = sock.getOutputStream()
                        if (parsed != null) {
                            val (start, end) = parsed
                            val len = (end - start + 1L).toInt()
                            val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                                "Content-Type: audio/mpeg\r\n" +
                                "Content-Range: bytes $start-$end/${payload.size}\r\n" +
                                "Content-Length: $len\r\n" +
                                "Connection: close\r\n\r\n"
                            out.write(hdr.toByteArray(Charsets.US_ASCII))
                            out.write(payload, start.toInt(), len)
                            out.flush()
                        }
                    } finally {
                        runCatching { sock.close() }
                    }
                }.start()
            }
        }
        t.isDaemon = true
        t.start()

        val tempDir: File = Files.createTempDirectory("parallel-mp3-test").toFile()
        try {
            val cache = AudioStreamCache(tempDir)
            val file = cache.prefetchParallel("bc_mp3_test", "http://127.0.0.1:${server.localPort}/track.mp3")
            assertNotNull(file)
            assertArrayEquals(payload, file!!.readBytes())
        } finally {
            runCatching { server.close() }
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun upgradeEvictsCachedThirdPartyFallbackAndMatcherHandlesUnicodeAndSingleLetters() {
        val tempDir: File = Files.createTempDirectory("third-party-evict-test").toFile()
        try {
            val cache = AudioStreamCache(tempDir)
            val badAudio = File(tempDir, "yt_VQH8ZTgna3Q.audio").apply { writeBytes(ByteArray(256) { 7 }) }
            cache.saveSourceMeta(
                cacheKey = "yt_VQH8ZTgna3Q",
                watchUrl = "https://firsttoelevenstems.bandcamp.com/track/r-u-mine-mix-stems-clicktrack",
                source = "bandcamp",
                videoId = "VQH8ZTgna3Q",
            )
            assertFalse(cache.isCached("yt_VQH8ZTgna3Q"))
            assertEquals(null, cache.getCachedFile("yt_VQH8ZTgna3Q"))
            assertFalse(badAudio.exists())

            val goodAudio = File(tempDir, "yt_goodVid1234.audio").apply { writeBytes(ByteArray(256) { 9 }) }
            cache.saveSourceMeta(
                cacheKey = "yt_goodVid1234",
                watchUrl = "https://www.youtube.com/watch?v=goodVid1234",
                source = "youtube",
                videoId = "goodVid1234",
            )
            assertTrue(Cache.isCached(cache, "yt_goodVid1234", requireVerifiedSource = true))
            assertEquals(
                goodAudio.absolutePath,
                Cache.getCachedFile(cache, "yt_goodVid1234", requireVerifiedSource = true)?.absolutePath,
            )

            // Unmarked legacy .audio files without .src metadata must be evicted when verified origin is required,
            // including before saving fresh .src metadata on a changed-key transition (sig_ -> yt_<vid>).
            val unmarkedAudio = File(tempDir, "yt_legacyNoSrc1.audio").apply { writeBytes(ByteArray(256) { 5 }) }
            assertFalse(Cache.isCached(cache, "yt_legacyNoSrc1", requireVerifiedSource = true))
            assertEquals(null, Cache.getCachedFile(cache, "yt_legacyNoSrc1", requireVerifiedSource = true))
            assertFalse(unmarkedAudio.exists())

            val legacyChangedKeyAudio = File(tempDir, "yt_changedKey99.audio").apply { writeBytes(ByteArray(256) { 6 }) }
            Cache.evictIfUnverified(cache, "yt_changedKey99")
            assertFalse(legacyChangedKeyAudio.exists())
            cache.saveSourceMeta(
                cacheKey = "yt_changedKey99",
                watchUrl = "https://www.youtube.com/watch?v=changedKey99",
                source = "youtube",
                videoId = "changedKey99",
            )
            assertEquals(null, Cache.getCachedFile(cache, "yt_changedKey99", requireVerifiedSource = true))

            // Restored queue items pointing at disabled third-party URLs must be rejected across playback/cast/prefetch.
            val bandcampTrack = TrackItem(
                entry = Entry(
                    key = "ext:bc1",
                    id = "ext:bc1",
                    title = "R U Mine?",
                    size = 0L,
                    sha256 = "",
                    local = false,
                    streamUrl = "https://t4.bcbits.com/stream/abc/mp3-128/123",
                ),
                title = "R U Mine?",
                artist = "Arctic Monkeys",
                album = "AM",
                albumKey = "am",
                hue = 0,
                seed = 1L,
                externalVideoId = "VQH8ZTgna3Q",
                externalSaveUrl = "https://firsttoelevenstems.bandcamp.com/track/r-u-mine-mix-stems-clicktrack",
                externalSaveKind = "bandcamp",
            )
            assertEquals("", Player.sanitizePersistedStreamUrl(bandcampTrack))
            val youtubeTrack = bandcampTrack.copy(
                entry = bandcampTrack.entry.copy(streamUrl = "https://rr1.googlevideo.com/videoplayback?itag=251"),
                externalSaveUrl = "https://www.youtube.com/watch?v=VQH8ZTgna3Q",
                externalSaveKind = "youtube",
            )
            assertEquals(
                "https://rr1.googlevideo.com/videoplayback?itag=251",
                Player.sanitizePersistedStreamUrl(youtubeTrack),
            )
            // User-explicit direct audio links (saveKind == "url") must be preserved even on
            // hosts that were previously used by automatic fallbacks.
            val explicitUrlTrack = bandcampTrack.copy(
                externalSaveUrl = "https://t4.bcbits.com/stream/abc/mp3-128/123",
                externalSaveKind = "url",
            )
            assertEquals(
                "https://t4.bcbits.com/stream/abc/mp3-128/123",
                Player.sanitizePersistedStreamUrl(explicitUrlTrack),
            )
            val explicitAudio = File(tempDir, "url_explicit1.audio").apply { writeBytes(ByteArray(128) { 3 }) }
            cache.saveSourceMeta(
                cacheKey = "url_explicit1",
                watchUrl = "https://t4.bcbits.com/stream/abc/mp3-128/123",
                source = "url",
            )
            assertEquals(
                explicitAudio.absolutePath,
                Cache.getCachedFile(cache, "url_explicit1", requireVerifiedSource = true)?.absolutePath,
            )

            // Unfinished / live HLS playlists without #EXT-X-ENDLIST must NOT be cached as VOD audio.
            assertFalse(
                Cache.isCompletedHlsVodPlaylist(
                    "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:42\n#EXTINF:6.0,\nseg42.ts\n",
                ),
            )
            assertTrue(
                Cache.isCompletedHlsVodPlaylist(
                    "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n",
                ),
            )
            assertTrue(
                Cache.isDisabledThirdPartySource(
                    "",
                    "https://t4.bcbits.com/stream/abc/mp3-128/123",
                ),
            )
            assertFalse(
                Cache.isDisabledThirdPartySource(
                    "youtube",
                    "https://rr1.googlevideo.com/videoplayback?itag=251",
                ),
            )
        } finally {
            tempDir.deleteRecursively()
        }

        // Unicode titles, distinct Roman numerals (incl. I vs bare Part), parenthesized parts,
        // standalone single-letter titles/artists (rejecting "DJ V"), and third-party uploaders.
        assertTrue(Identity.isStrongMatch("YOASOBI", "夜に駆ける", "YOASOBI", "夜に駆ける", 261, 261))
        assertFalse(Identity.isStrongMatch("YOASOBI", "夜に駆ける", "Other Artist", "夜に駆ける", 261, 261))
        assertFalse(Identity.isStrongMatch("Bach", "Suite Part I", "Bach", "Suite Part", 200, 200))
        assertTrue(Identity.isStrongMatch("Bach", "Suite Part I", "Bach", "Suite Part I", 200, 200))
        assertFalse(Identity.isStrongMatch("Bach", "Suite I", "Bach", "Suite", 200, 200))
        assertFalse(Identity.isStrongMatch("Bach", "Suite (I - Remastered)", "Bach", "Suite (II - Remastered)", 200, 200))
        assertTrue(Identity.isStrongMatch("Bach", "Suite (I - Remastered)", "Bach", "Suite (I - Remastered)", 200, 200))
        assertTrue(Identity.isStrongMatch("Bach", "Bach: Goldberg Variations", "Bach", "Bach: Goldberg Variations", 240, 240))
        assertFalse(Identity.isStrongMatch("Bach", "Bach: Suite I - Prelude", "Bach", "Bach: Suite II - Prelude", 200, 200))
        assertFalse(Identity.isStrongMatch("Bach", "Bach: I - Prelude", "Bach", "Bach: V - Prelude", 200, 200))
        assertFalse(Identity.isStrongMatch("Bach", "Suite 1 Part 2", "Bach", "Suite 2 Part 1", 200, 200))
        assertFalse(Identity.isStrongMatch("Daft Punk", "One More Time", "Daft Punk", "One More Time (Remixed)", 320, 320))
        assertFalse(Identity.isStrongMatch("V", "Suite Part", "V", "Suite Part V", 200, 200))
        assertTrue(Identity.isStrongMatch("The 1975", "The 1975 - Somebody Else", "The 1975", "Somebody Else", 347, 347))
        assertFalse(Identity.isStrongMatch("Bach", "Suite (1 - Remastered)", "Bach", "Suite (2 - Remastered)", 200, 200))
        assertFalse(Identity.isStrongMatch("Little Mix", "Black Magic", "Little Mix", "Black Magic (Mix)", 211, 211))
        assertTrue(Identity.isStrongMatch("Little Mix", "Black Magic", "Little Mix", "Black Magic", 211, 211))
        assertFalse(Identity.isStrongMatch("Chopin", "Prelude in E Minor", "Chopin", "Prelude in B Minor", 180, 180))
        assertFalse(Identity.isStrongMatch("Chopin", "Prelude in C Minor", "Chopin", "Prelude in C# Minor", 180, 180))
        assertFalse(Identity.isStrongMatch("Chopin", "Prelude in C Minor", "Chopin", "Prelude in C Sharp Minor", 180, 180))
        assertFalse(Identity.isStrongMatch("Little Mix", "Little Mix - Black Magic", "Little Mix", "Black Magic (Mix)", 211, 211))
        assertFalse(Identity.isStrongMatch("DJ V", "Slow Dancing", "DJ M, V", "Slow Dancing", 187, 187))
        assertFalse(Identity.isStrongMatch("DJ V", "Slow Dancing", "DJ M,V", "Slow Dancing", 187, 187))
        assertFalse(Identity.isStrongMatch("DJ V", "Slow Dancing", "DJ M&V", "Slow Dancing", 187, 187))
        assertFalse(Identity.isStrongMatch("DJ V", "Slow Dancing", "DJ, V", "Slow Dancing", 187, 187))
        assertFalse(Identity.isStrongMatch("DJ V", "Slow Dancing", "DJ M feat.V", "Slow Dancing", 187, 187))
        assertFalse(Identity.isStrongMatch("DJ V", "Slow Dancing", "DJ M feat. V", "Slow Dancing", 187, 187))
        assertTrue(Identity.isStrongMatch("AC/DC", "Back in Black", "AC/DC", "Back in Black", 255, 255))
        assertTrue(Identity.isStrongMatch("Simon & Garfunkel", "The Sound of Silence", "Simon & Garfunkel", "The Sound of Silence", 185, 185))
        assertTrue(Identity.isStrongMatch("Simon & Garfunkel", "The Sound of Silence", "Simon & Garfunkel - Topic", "The Sound of Silence", 185, 185))
        assertFalse(Identity.isStrongMatch("Simon & Garfunkel", "The Sound of Silence", "Paul Simon", "The Sound of Silence", 185, 185))
        assertFalse(Identity.isStrongMatch("Chopin", "Prelude (C Minor - Remastered)", "Chopin", "Prelude (C# Minor - Remastered)", 180, 180))
        assertFalse(Identity.isStrongMatch("Little Mix feat. Jason Derulo", "Little Mix feat. Jason Derulo - Secret Love Song", "Little Mix feat. Jason Derulo", "Little Mix feat. Jason Derulo - Secret Love Song (Mix)", 249, 249))
        assertFalse(Identity.isStrongMatch("Linkin Park", "Faint", "Linkin Park", "Faint - Linkin Park (Official Remix)", 162, 162))
        assertFalse(Identity.isStrongMatch("Linkin Park", "Faint", "Linkin Park", "Faint (Official Click-Track Audio)", 162, 162))
        assertTrue(Identity.isStrongMatch("Linkin Park", "Faint", "Linkin Park", "Faint - Linkin Park (Official Audio)", 162, 162))
        assertFalse(Identity.isStrongMatch("Wings", "Live and Let Die", "Wings", "Live and Let Die (Live)", 193, 193))
        assertFalse(Identity.isStrongMatch("Wings", "Live and Let Die (Live)", "Wings", "Live and Let Die", 193, 193))
        assertTrue(Identity.isStrongMatch("Wings", "Live and Let Die", "Wings", "Live and Let Die", 193, 193))
        assertTrue(Identity.isStrongMatch("Wings", "Live and Let Die (Live)", "Wings", "Live and Let Die (Live)", 193, 193))
        assertFalse(Identity.isStrongMatch("+44", "When Your Heart Stops Beating", "44", "When Your Heart Stops Beating", 192, 192))
        assertTrue(Identity.isStrongMatch("+44", "When Your Heart Stops Beating", "+44 - Topic", "When Your Heart Stops Beating", 192, 192))
        assertFalse(Identity.isStrongMatch("Pink Floyd", "Money", "The Australian Pink Floyd Show", "Money", 382, 382))
        assertFalse(Identity.isStrongMatch("Pink Floyd", "Money", "Pink Floyd (Unofficial Orchestra)", "Money", 382, 382))
        assertTrue(Identity.isStrongMatch("Pink Floyd", "Money", "Pink Floyd - Topic", "Money", 382, 382))
        assertFalse(Identity.isStrongMatch("!!!", "Me and Giuliani Down by the School Yard", "Other Artist", "Me and Giuliani Down by the School Yard", 543, 543))
        assertTrue(Identity.isStrongMatch("!!!", "Me and Giuliani Down by the School Yard", "!!!", "Me and Giuliani Down by the School Yard", 543, 543))
        assertFalse(Identity.isStrongMatch("The The", "This Is the Day", "The The", "This Is the Day - The Remix", 297, 297))
        assertFalse(Identity.isStrongMatch("Simon & Garfunkel", "The Sound of Silence", "Simon & Garfunkel (Unofficial Orchestra)", "The Sound of Silence", 185, 185))
        assertFalse(Identity.isStrongMatch("Live", "Lightning Crashes", "Live", "Lightning Crashes - Live", 325, 325))
        assertTrue(Identity.isStrongMatch("Live", "Lightning Crashes", "Live", "Lightning Crashes", 325, 325))
        assertFalse(Identity.isStrongMatch("+44", "When Your Heart Stops Beating", "+44", "44 - When Your Heart Stops Beating", 192, 192))
        assertFalse(Identity.isStrongMatch("Wings feat. Live", "Live and Let Die", "Wings", "Live and Let Die", 193, 193))
        assertFalse(Identity.isStrongMatch("Wings feat. Live", "Live and Let Die", "", "Wings - Live and Let Die", 193, 193))
        assertFalse(Identity.isStrongMatch("Earth, Wind & Fire", "September", "Earth, Wind & Fire (Unofficial Orchestra)", "September", 215, 215))
        assertTrue(Identity.isStrongMatch("Earth, Wind & Fire", "September", "Earth, Wind & Fire - Topic", "September", 215, 215))
        assertTrue(Identity.isStrongMatch("V & IU", "Love wins all", "V, IU", "Love wins all", 271, 271))
        assertTrue(Identity.isStrongMatch("V & IU", "Love wins all", "V, IU", "V, IU - Love wins all", 271, 271))
        assertTrue(Identity.isStrongMatch("V & IU", "Love wins all", "", "V, IU - Love wins all", 271, 271))
        assertTrue(Identity.isStrongMatch("V & IU", "Love wins all", "", "Love wins all - V, IU (Official Audio)", 271, 271))
        assertFalse(Identity.isStrongMatch("Linkin Park", "Faint", "Linkin Park", "Faint (Official Mash-Up)", 162, 162))
        assertFalse(Identity.isStrongMatch("Linkin Park", "Faint", "Linkin Park", "Faint (Official Vocals Only)", 162, 162))
        assertFalse(Identity.isStrongMatch("Daft Punk", "One More Time", "Daft Punk", "One More Time (Official Piano Version)", 320, 320))
        assertFalse(Identity.isStrongMatch("Daft Punk", "One More Time", "Daft Punk", "One More Time - Official Piano Version", 320, 320))
        assertFalse(Identity.isStrongMatch("The Piano Guys", "A Thousand Years", "The Piano Guys", "A Thousand Years - Official Piano Version", 286, 286))
        assertFalse(Identity.isStrongMatch("Years & Years", "King", "Years", "King", 215, 215))
        assertFalse(Identity.isStrongMatch("Years & Years", "King", "", "Years - King - Years", 215, 215))
        assertFalse(Identity.isStrongMatch("Years & Years", "Years of Love", "", "Years of Love - Years & Love - Love & Years", 215, 215))
        assertFalse(Identity.isStrongMatch("Billy Joel", "Piano Man", "Billy Joel", "Piano Man - Official Piano Version", 339, 339))
        assertTrue(Identity.isStrongMatch("Daft Punk", "Intro", "Daft Punk", "Intro", 10, 10))
        assertFalse(Identity.isStrongMatch("Daft Punk", "Intro", "Daft Punk", "Intro", 60, 10))
        assertFalse(Identity.isStrongMatch("Taylor Swift feat. Kendrick Lamar", "Bad Blood", "Taylor Swift", "Bad Blood", 200, 200))
        assertTrue(Identity.isStrongMatch("Taylor Swift feat. Kendrick Lamar", "Bad Blood", "Taylor Swift, Kendrick Lamar", "Bad Blood", 200, 200))
        // TrackItem must preserve expectedDurationSec across JSON serialization for queue/prefetch/cast.
        val shortEntry = Entry(key = "ext:song:short", id = "ext:song:short", title = "Intro", size = 0L, sha256 = "", local = false, streamUrl = "")
        val shortTrack = TrackItem(
            entry = shortEntry,
            title = "Intro",
            artist = "Daft Punk",
            album = "Discovery",
            albumKey = "",
            hue = 0,
            seed = 1L,
            externalStreamSource = "Streaming",
            expectedDurationSec = 10,
        )
        assertEquals(10, TrackItem.fromJson(shortTrack.toJson()).expectedDurationSec)
        // Native & fallback resolved audio streams must both validate resolved duration for metadata-derived tracks.
        val resolved60s = ResolvedAudioStream(
            streamUrl = "https://rr1.googlevideo.com/videoplayback?itag=251",
            userAgent = "TestAgent/1.0",
            watchUrl = "https://www.youtube.com/watch?v=wrong60s123",
            source = "youtube",
            durationMs = 60_000L,
            videoId = "wrong60s123",
        )
        val resolved10s = resolved60s.copy(durationMs = 10_000L, videoId = "right10s123")
        assertFalse(
            Discovery.isAcceptableResolvedAudioStream(
                stream = resolved60s,
                metadataDerived = true,
                expectedDurationSec = 10,
            ),
        )
        assertTrue(
            Discovery.isAcceptableResolvedAudioStream(
                stream = resolved10s,
                metadataDerived = true,
                expectedDurationSec = 10,
            ),
        )
        assertTrue(
            Discovery.isAcceptableResolvedAudioStream(
                stream = resolved60s,
                metadataDerived = false,
                expectedDurationSec = 10,
            ),
        )
        // Candidate ranking and strict punctuation-mismatch duration validation (Pink Floyd "In the Flesh?" vs "In the Flesh").
        val fleshQ = Discovery.rankedTrackCandidate("fleshQ12345", "Pink Floyd", "In the Flesh?", 196)
        val fleshP = Discovery.rankedTrackCandidate("fleshP12345", "Pink Floyd", "In the Flesh", 255)
        assertEquals("fleshQ12345" to true, Discovery.pickBestMatchingCandidate(listOf(fleshP, fleshQ), "Pink Floyd", "In the Flesh?", 196))
        assertEquals("fleshQ12345" to true, Discovery.pickBestMatchingCandidate(listOf(fleshQ, fleshP), "Pink Floyd", "In the Flesh?", 196))
        assertEquals("fleshP12345" to true, Discovery.pickBestMatchingCandidate(listOf(fleshP, fleshQ), "Pink Floyd", "In the Flesh", 255))
        assertEquals("fleshP12345" to true, Discovery.pickBestMatchingCandidate(listOf(fleshQ, fleshP), "Pink Floyd", "In the Flesh", 255))
        assertEquals(null, Discovery.pickBestMatchingCandidate(listOf(fleshP), "Pink Floyd", "In the Flesh?", 196))
        assertEquals(null, Discovery.pickBestMatchingCandidate(listOf(fleshQ), "Pink Floyd", "In the Flesh", 255))
        assertEquals("fleshQ12345" to true, Discovery.pickBestMatchingCandidate(listOf(fleshP, fleshQ), "Pink Floyd", "Pink Floyd - In the Flesh?", 0))
        assertEquals("fleshQ12345" to true, Discovery.pickBestMatchingCandidate(listOf(fleshQ, fleshP), "Pink Floyd", "Pink Floyd - In the Flesh?", 0))
        assertFalse(Identity.resolvedDurationMatches(255, 196, exactPunctTitle = false))
        assertFalse(Identity.resolvedDurationMatches(196, 255, exactPunctTitle = false))
        assertTrue(Identity.resolvedDurationMatches(202, 201, exactPunctTitle = false))
        // Cross-field featured-artist credit equivalence without accepting solo-vs-duet substitutions.
        assertTrue(Identity.isStrongMatch("Taylor Swift", "Bad Blood (feat. Kendrick Lamar)", "Taylor Swift, Kendrick Lamar", "Bad Blood", 200, 200))
        assertFalse(Identity.isStrongMatch("Taylor Swift", "Bad Blood (feat. Kendrick Lamar)", "Taylor Swift", "Bad Blood", 200, 200))
        assertTrue(Identity.isStrongMatch("Taylor Swift, Kendrick Lamar", "Bad Blood", "Taylor Swift", "Bad Blood (feat. Kendrick Lamar)", 200, 200))
        assertFalse(Identity.isStrongMatch("Taylor Swift", "Bad Blood", "Taylor Swift", "Bad Blood (feat. Kendrick Lamar)", 200, 200))
        assertFalse(Identity.isStrongMatch("Taylor Swift", "Bad Blood", "Taylor Swift, Kendrick Lamar", "Bad Blood", 200, 200))
        assertTrue(Identity.isStrongMatch("Nathan Dawe", "No Time for Tears (feat. Little Mix)", "Nathan Dawe, Little Mix", "No Time for Tears", 196, 196))
        assertTrue(Identity.isStrongMatch("Nathan Dawe, Little Mix", "No Time for Tears", "Nathan Dawe", "No Time for Tears (feat. Little Mix)", 196, 196))
        assertFalse(Identity.isStrongMatch("Nathan Dawe", "No Time for Tears (feat. Little Mix)", "Nathan Dawe, Little Mix", "No Time for Tears (Mix)", 196, 196))
        // Strict default duration check on native-resolved metadata matches rejects 255s for 196s.
        val resolved255s = resolved60s.copy(durationMs = 255_000L, videoId = "fleshP12345")
        val resolved196s = resolved60s.copy(durationMs = 196_000L, videoId = "fleshQ12345")
        assertFalse(
            Discovery.isAcceptableResolvedAudioStream(
                stream = resolved255s,
                metadataDerived = true,
                expectedDurationSec = 196,
            ),
        )
        assertTrue(
            Discovery.isAcceptableResolvedAudioStream(
                stream = resolved196s,
                metadataDerived = true,
                expectedDurationSec = 196,
            ),
        )
        // In-memory metadata cache key must be collision-free across delimiter characters.
        assertTrue(
            Discovery.buildResolvedAudioCacheKey("", "A|B", "C", 180) !=
                Discovery.buildResolvedAudioCacheKey("", "A", "B|C", 180),
        )
        // Featured-artist multiplicity ("Years & Years") and combined-prefix exact ranking.
        assertTrue(Identity.isStrongMatch("Jax Jones", "Play (feat. Years & Years)", "Jax Jones, Years & Years", "Play", 186, 186))
        assertFalse(Identity.isStrongMatch("Jax Jones", "Play (feat. Years & Years)", "Jax Jones, Years", "Play", 186, 186))
        val combinedPrefixCand = Discovery.rankedTrackCandidate(
            "tears123456",
            "Nathan Dawe, Little Mix",
            "Nathan Dawe, Little Mix - No Time for Tears",
            196,
        )
        assertEquals(
            "tears123456" to true,
            Discovery.pickBestMatchingCandidate(
                listOf(combinedPrefixCand),
                "Nathan Dawe",
                "No Time for Tears (feat. Little Mix)",
                196,
            ),
        )
        // Parser-to-ranking end-to-end: YTM multi-artist runs (both linked and partially linked)
        // must preserve all collaborating artists so duets match duets and solo requests reject duets.
        val ytmDuetRow = org.json.JSONObject(
            """
            {
              "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [ { "text": "Bad Blood" } ] } } },
                {
                  "musicResponsiveListItemFlexColumnRenderer": {
                    "text": {
                      "runs": [
                        { "text": "Song" },
                        { "text": " • " },
                        { "text": "Taylor Swift", "navigationEndpoint": { "browseEndpoint": { "browseId": "UC1111111111111111111111", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" } } } } },
                        { "text": " & " },
                        { "text": "Kendrick Lamar", "navigationEndpoint": { "browseEndpoint": { "browseId": "UC2222222222222222222222", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" } } } } },
                        { "text": " • " },
                        { "text": "3:20" }
                      ]
                    }
                  }
                }
              ]
            }
            """.trimIndent(),
        )
        val parsedDuet = Discovery.parseYtmSongFromRow(ytmDuetRow, "duet1234567", "Bad Blood", "")
        assertNotNull(parsedDuet)
        assertEquals("Taylor Swift & Kendrick Lamar", parsedDuet!!.artist)
        val duetCand = Discovery.rankedTrackCandidate(parsedDuet.videoId, parsedDuet.artist, parsedDuet.title, parsedDuet.durationSecs)
        assertEquals(
            "duet1234567" to true,
            Discovery.pickBestMatchingCandidate(listOf(duetCand), "Taylor Swift", "Bad Blood (feat. Kendrick Lamar)", 200),
        )
        assertEquals(
            null,
            Discovery.pickBestMatchingCandidate(listOf(duetCand), "Taylor Swift", "Bad Blood", 200),
        )
        val partialYtmRow = org.json.JSONObject(
            """
            {
              "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [ { "text": "Slow Dancing" } ] } } },
                {
                  "musicResponsiveListItemFlexColumnRenderer": {
                    "text": {
                      "runs": [
                        { "text": "Song" },
                        { "text": " • " },
                        { "text": "V", "navigationEndpoint": { "browseEndpoint": { "browseId": "UC3333333333333333333333", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" } } } } },
                        { "text": " & " },
                        { "text": "IU" },
                        { "text": " • " },
                        { "text": "3:07" }
                      ]
                    }
                  }
                }
              ]
            }
            """.trimIndent(),
        )
        val parsedPartial = Discovery.parseYtmSongFromRow(partialYtmRow, "part1234567", "Slow Dancing", "")
        assertNotNull(parsedPartial)
        assertEquals("V & IU", parsedPartial!!.artist)
        val partialCand = Discovery.rankedTrackCandidate(parsedPartial.videoId, parsedPartial.artist, parsedPartial.title, parsedPartial.durationSecs)
        assertEquals(null, Discovery.pickBestMatchingCandidate(listOf(partialCand), "V", "Slow Dancing", 187))
        assertEquals("part1234567" to true, Discovery.pickBestMatchingCandidate(listOf(partialCand), "V, IU", "Slow Dancing", 187))
        // Combined prefix preserves guest credits even when artist column lists only primary artist.
        assertTrue(Identity.isStrongMatch("Nathan Dawe", "No Time for Tears (feat. Little Mix)", "Nathan Dawe", "Nathan Dawe, Little Mix - No Time for Tears", 196, 196))
        assertFalse(Identity.isStrongMatch("Nathan Dawe", "No Time for Tears (feat. Little Mix)", "Other Performer", "Nathan Dawe, Little Mix - No Time for Tears", 196, 196))
        // Clean vs Explicit qualifiers must not collapse into identical titles.
        assertFalse(Identity.isStrongMatch("Artist", "Song (Clean)", "Artist", "Song (Explicit)", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Song (Clean)", "Artist", "Song (Clean)", 200, 200))
        assertEquals(
            "clen1234567" to true,
            Discovery.pickBestMatchingCandidate(
                listOf(
                    Discovery.rankedTrackCandidate("expl1234567", "Artist", "Song (Explicit)", 200),
                    Discovery.rankedTrackCandidate("clen1234567", "Artist", "Song (Clean)", 200),
                ),
                "Artist",
                "Song (Clean)",
                200,
            ),
        )
        // Raw YTM row parsing must preserve (Explicit) qualifiers and unlinked artist names
        // containing "play"/"view" substrings (e.g. "Coldplay & BTS").
        val rawExplicitRow = org.json.JSONObject(
            """
            {
              "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [ { "text": "Song (Explicit)" } ] } } },
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [ { "text": "Song" }, { "text": " • " }, { "text": "Artist" }, { "text": " • " }, { "text": "3:20" } ] } } }
              ]
            }
            """.trimIndent(),
        )
        val parsedExplicit = Discovery.parseYtmSongFromRow(rawExplicitRow, "expl1234567", "Song (Explicit)", "")
        assertNotNull(parsedExplicit)
        assertEquals("Song (Explicit)", parsedExplicit!!.title)
        val explicitCand = Discovery.rankedTrackCandidate(parsedExplicit.videoId, parsedExplicit.artist, parsedExplicit.title, parsedExplicit.durationSecs)
        assertEquals(null, Discovery.pickBestMatchingCandidate(listOf(explicitCand), "Artist", "Song (Clean)", 200))
        assertEquals(null, Discovery.pickBestMatchingCandidate(listOf(explicitCand), "Artist", "Song", 200))
        assertEquals("expl1234567" to true, Discovery.pickBestMatchingCandidate(listOf(explicitCand), "Artist", "Song (Explicit)", 200))

        val coldplayDuetRow = org.json.JSONObject(
            """
            {
              "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [ { "text": "My Universe" } ] } } },
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [ { "text": "Song" }, { "text": " • " }, { "text": "Coldplay & BTS" }, { "text": " • " }, { "text": "1.2B plays" }, { "text": " • " }, { "text": "3:48" } ] } } }
              ]
            }
            """.trimIndent(),
        )
        val parsedColdplay = Discovery.parseYtmSongFromRow(coldplayDuetRow, "univ1234567", "My Universe", "", defaultArtist = "Coldplay")
        assertNotNull(parsedColdplay)
        assertEquals("Coldplay & BTS", parsedColdplay!!.artist)
        assertEquals("1.2B plays", parsedColdplay.playsText)
        val coldplayCand = Discovery.rankedTrackCandidate(parsedColdplay.videoId, parsedColdplay.artist, parsedColdplay.title, parsedColdplay.durationSecs)
        assertEquals(null, Discovery.pickBestMatchingCandidate(listOf(coldplayCand), "Coldplay", "My Universe", 228))
        assertEquals("univ1234567" to true, Discovery.pickBestMatchingCandidate(listOf(coldplayCand), "Coldplay & BTS", "My Universe", 228))

        // Channel-suffixed artist + artist-prefixed title, featured-only title requests, reversed roles,
        // artist names ending in X, and Mono/Stereo/Single/Album qualifiers.
        assertTrue(Identity.isStrongMatch("Linkin Park", "Faint", "Linkin Park Official", "Linkin Park - Faint", 162, 162))
        assertTrue(Identity.isStrongMatch("Linkin Park", "Faint", "Linkin Park Official", "Linkin Park VEVO - Faint", 162, 162))
        assertTrue(Identity.isStrongMatch("Lil Nas X", "Old Town Road", "Lil Nas X Official", "Lil Nas X - Old Town Road", 157, 157))
        assertTrue(Identity.isStrongMatch("", "Bad Blood (feat. Kendrick Lamar)", "Taylor Swift, Kendrick Lamar", "Bad Blood", 200, 200))
        assertTrue(Identity.isStrongMatch("", "Bad Blood (feat. Kendrick Lamar)", "Taylor Swift", "Bad Blood (feat. Kendrick Lamar)", 200, 200))
        assertFalse(Identity.isStrongMatch("", "Bad Blood (feat. Kendrick Lamar)", "Kendrick Lamar", "Bad Blood", 200, 200))
        assertFalse(Identity.isStrongMatch("", "Bad Blood (feat. Kendrick Lamar)", "Kendrick Lamar", "Bad Blood (feat. Taylor Swift)", 200, 200))
        assertFalse(Identity.isStrongMatch("", "Bad Blood (feat. Kendrick Lamar)", "Kendrick Lamar", "Bad Blood (feat. Kendrick Lamar)", 200, 200))
        assertFalse(Identity.isStrongMatch("Taylor Swift", "Bad Blood (feat. Kendrick Lamar)", "Kendrick Lamar", "Bad Blood (feat. Taylor Swift)", 200, 200))
        assertFalse(Identity.isStrongMatch("Taylor Swift feat. Kendrick Lamar", "Bad Blood", "Kendrick Lamar feat. Taylor Swift", "Bad Blood", 200, 200))
        assertTrue(Identity.isStrongMatch("Taylor Swift, Kendrick Lamar", "Bad Blood (feat. Kendrick Lamar)", "Taylor Swift", "Bad Blood (feat. Kendrick Lamar)", 200, 200))
        assertTrue(Identity.isStrongMatch("Lil Nas X & Billy Ray Cyrus", "Old Town Road", "Lil Nas X, Billy Ray Cyrus", "Old Town Road", 157, 157))
        assertTrue(Identity.isStrongMatch("Artist", "?", "Artist", "?", 180, 180))
        assertFalse(Identity.isStrongMatch("Artist", "?", "Artist", "!", 180, 180))
        assertTrue(Identity.isStrongMatch("Artist", "❤️", "Artist", "❤️", 180, 180))
        assertFalse(Identity.isStrongMatch("Artist", "#", "Artist", "Sharp", 180, 180))
        assertTrue(Identity.isStrongMatch("Artist", "#", "Artist", "#", 180, 180))
        assertTrue(Identity.isStrongMatch("Artist, Guest feat. Guest", "Song", "Artist, Guest feat. Guest", "Song", 200, 200))
        assertFalse(Identity.isStrongMatch("Kendrick Lamar, Taylor Swift", "Taylor Swift feat. Kendrick Lamar - Bad Blood", "Kendrick Lamar feat. Taylor Swift", "Bad Blood", 200, 200))
        assertTrue(Identity.isStrongMatch("Lil Nas X feat. Billy Ray Cyrus", "Old Town Road", "Lil Nas X", "Lil Nas X - Old Town Road (feat. Billy Ray Cyrus)", 157, 157))
        // Radio renderer must preserve collaborating artists from longBylineText when shortBylineText is absent.
        val radioJson = """
            {
              "contents": [
                {
                  "playlistPanelVideoRenderer": {
                    "videoId": "radDuet1234",
                    "title": { "runs": [ { "text": "Bad Blood" } ] },
                    "lengthText": { "runs": [ { "text": "3:20" } ] },
                    "longBylineText": {
                      "runs": [
                        { "text": "Taylor Swift", "navigationEndpoint": { "browseEndpoint": { "browseId": "UC1111111111111111111111", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" } } } } },
                        { "text": " & " },
                        { "text": "Kendrick Lamar", "navigationEndpoint": { "browseEndpoint": { "browseId": "UC2222222222222222222222", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" } } } } },
                        { "text": " • " },
                        { "text": "1989", "navigationEndpoint": { "browseEndpoint": { "browseId": "MPREb_12345", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ALBUM" } } } } }
                      ]
                    }
                  }
                }
              ]
            }
        """.trimIndent()
        val radioTracks = ExternalDiscoveryApi.parseYouTubeRadioNext(radioJson)
        assertEquals(1, radioTracks.size)
        assertEquals("Taylor Swift & Kendrick Lamar", radioTracks[0].artist)
        assertEquals("1989", radioTracks[0].album)
        // When shortBylineText truncates collaborators, prefer the full linked longBylineText artist segment.
        val truncatedShortRadioJson = """
            {
              "contents": [
                {
                  "playlistPanelVideoRenderer": {
                    "videoId": "radDuet5678",
                    "title": { "runs": [ { "text": "Bad Blood" } ] },
                    "lengthText": { "runs": [ { "text": "3:20" } ] },
                    "shortBylineText": { "runs": [ { "text": "Taylor Swift" } ] },
                    "longBylineText": {
                      "runs": [
                        { "text": "Taylor Swift", "navigationEndpoint": { "browseEndpoint": { "browseId": "UC1111111111111111111111", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" } } } } },
                        { "text": " & " },
                        { "text": "Kendrick Lamar", "navigationEndpoint": { "browseEndpoint": { "browseId": "UC2222222222222222222222", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" } } } } },
                        { "text": " • " },
                        { "text": "1989", "navigationEndpoint": { "browseEndpoint": { "browseId": "MPREb_12345", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ALBUM" } } } } }
                      ]
                    }
                  }
                }
              ]
            }
        """.trimIndent()
        val truncatedRadioTracks = ExternalDiscoveryApi.parseYouTubeRadioNext(truncatedShortRadioJson)
        assertEquals(1, truncatedRadioTracks.size)
        assertEquals("Taylor Swift & Kendrick Lamar", truncatedRadioTracks[0].artist)
        // Symmetric combined artist prefixes, reconciled target primaries, exact featured-only
        // credits, and omitted-duration long/short recordings must match native semantics.
        assertTrue(Identity.isStrongMatch("Artist", "Song (feat. Guest)", "Artist", "Artist, Guest - Song", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Artist, Guest - Song", "Artist", "Song (feat. Guest)", 200, 200))
        assertFalse(Identity.isStrongMatch("Artist", "Song (feat. Guest)", "Artist", "Guest, Artist - Song", 200, 200))
        assertFalse(Identity.isStrongMatch("Artist", "Guest, Artist - Song", "Artist", "Song (feat. Guest)", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Artist, Guest - Song (feat. Other)", "Artist, Guest feat. Other", "Song", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist, Guest feat. Other", "Song", "Artist", "Artist, Guest - Song (feat. Other)", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Song (feat. Roxy Music)", "Artist, Roxy Music", "Song", 200, 200))
        assertFalse(Identity.isStrongMatch("", "Bad Blood", "Taylor Swift (feat. Kendrick Lamar)", "Bad Blood", 200, 0))
        assertFalse(Identity.isStrongMatch("", "Bad Blood", "Taylor Swift (with Kendrick Lamar)", "Bad Blood", 200, 0))
        assertTrue(Identity.isStrongMatch("Artist (feat. Guest)", "Artist - Song", "Artist", "Song (feat. Guest)", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Song (feat. Guest)", "Artist (feat. Guest)", "Artist - Song", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Song (feat. Guest)", "Artist", "Artist (feat. Guest) - Song", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Artist (feat. Guest) - Song", "Artist", "Song (feat. Guest)", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Artist (feat. Guest) - Song", "Artist", "Artist, Guest - Song", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Artist, Guest - Song", "Artist", "Artist (feat. Guest) - Song", 200, 200))
        // Duet target prefix must not match solo candidate, Unicode 'İ' expansion must not throw,
        // single-linked artist with comma must match featured-only title requests, and title-only
        // searches must allow legitimate artist names containing marker words ("Little Mix").
        assertFalse(Identity.isStrongMatch("Artist", "Artist, Guest - Song", "Artist", "Song", 200, 200))
        assertFalse(Identity.isStrongMatch("Artist", "Song", "Artist", "Artist, Guest - Song", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "İKİ feat. V", "Artist", "İKİ feat. V", 200, 200))
        assertTrue(Identity.isStrongMatch("", "Black Magic", "Little Mix", "Black Magic", 211, 0))
        assertFalse(Identity.isStrongMatch("", "Black Magic", "Little Mix", "Black Magic (Remix)", 211, 0))
        assertTrue(Identity.isStrongMatch("", "No Time for Tears (feat. Little Mix)", "Nathan Dawe, Little Mix", "No Time for Tears", 196, 196))
        assertEquals(
            "seeYouAg123" to true,
            Discovery.pickBestMatchingCandidate(
                candidates = listOf(
                    Discovery.rankedTrackCandidate(
                        videoId = "seeYouAg123",
                        artist = "Tyler, The Creator",
                        title = "See You Again (feat. Kali Uchis)",
                        durationSec = 180,
                        linkedArtists = listOf("Tyler, The Creator"),
                    ),
                ),
                cleanArtist = "",
                cleanTitle = "See You Again (feat. Kali Uchis)",
                expectedDurationSec = 0,
            ),
        )
        assertEquals(
            "seeYouLink1" to true,
            Discovery.pickBestMatchingCandidate(
                candidates = listOf(
                    Discovery.rankedTrackCandidate(
                        videoId = "seeYouLink1",
                        artist = "Tyler, The Creator & Kali Uchis",
                        title = "See You Again",
                        durationSec = 180,
                        linkedArtists = listOf("Tyler, The Creator", "Kali Uchis"),
                    ),
                ),
                cleanArtist = "",
                cleanTitle = "See You Again (feat. Kali Uchis)",
                expectedDurationSec = 0,
            ),
        )
        assertFalse(Identity.isStrongMatch("", "Faint", "Karaoke Version", "Faint", 162, 162))
        assertFalse(Identity.isStrongMatch("", "No Time for Tears (feat. Little Mix)", "Karaoke Version, Little Mix", "No Time for Tears", 196, 196))
        assertTrue(Identity.isStrongMatch("", "Lightning Crashes", "Live", "Lightning Crashes", 325, 325))
        assertEquals(
            "playYears01" to true,
            Discovery.pickBestMatchingCandidate(
                candidates = listOf(
                    Discovery.rankedTrackCandidate(
                        videoId = "playYears01",
                        artist = "Jax Jones & Years & Years",
                        title = "Play",
                        durationSec = 186,
                        linkedArtists = listOf("Jax Jones", "Years & Years"),
                    ),
                ),
                cleanArtist = "",
                cleanTitle = "Play (feat. Years & Years)",
                expectedDurationSec = 0,
            ),
        )
        assertEquals(
            "seeYouLink2" to true,
            Discovery.pickBestMatchingCandidate(
                candidates = listOf(
                    Discovery.rankedTrackCandidate(
                        videoId = "seeYouLink2",
                        artist = "Tyler, The Creator & Kali Uchis",
                        title = "Tyler, The Creator & Kali Uchis - See You Again",
                        durationSec = 180,
                        linkedArtists = listOf("Tyler, The Creator", "Kali Uchis"),
                    ),
                ),
                cleanArtist = "",
                cleanTitle = "See You Again (feat. Kali Uchis)",
                expectedDurationSec = 0,
            ),
        )
        assertEquals(
            null,
            Discovery.pickBestMatchingCandidate(
                candidates = listOf(
                    Discovery.rankedTrackCandidate(
                        videoId = "badbloodD12",
                        artist = "Taylor Swift",
                        title = "Taylor Swift, Kendrick Lamar - Bad Blood",
                        durationSec = 200,
                        linkedArtists = listOf("Taylor Swift"),
                    ),
                ),
                cleanArtist = "",
                cleanTitle = "Bad Blood",
                expectedDurationSec = 0,
            ),
        )
        // Separate linked artist segments must all be collected, while individual linked artist
        // boundaries ("Tyler, The Creator") are preserved for title-only searches.
        val splitLinkedMeta = Discovery.extractYtmArtistMeta(
            org.json.JSONArray(
                """[
                    {"text":"Song"},
                    {"text":" • "},
                    {"text":"Taylor Swift","navigationEndpoint":{"browseEndpoint":{"browseId":"UC1111111111111111111111","browseEndpointContextSupportedConfigs":{"browseEndpointContextMusicConfig":{"pageType":"MUSIC_PAGE_TYPE_ARTIST"}}}}},
                    {"text":" • "},
                    {"text":"Kendrick Lamar","navigationEndpoint":{"browseEndpoint":{"browseId":"UC2222222222222222222222","browseEndpointContextSupportedConfigs":{"browseEndpointContextMusicConfig":{"pageType":"MUSIC_PAGE_TYPE_ARTIST"}}}}},
                    {"text":" • "},
                    {"text":"3:20"}
                ]""",
            ),
        )
        assertEquals("Taylor Swift, Kendrick Lamar", splitLinkedMeta.artist)
        assertEquals(listOf("Taylor Swift", "Kendrick Lamar"), splitLinkedMeta.linkedArtists)
        val tylerMeta = Discovery.extractYtmArtistMeta(
            org.json.JSONArray(
                """[
                    {"text":"Tyler, The Creator","navigationEndpoint":{"browseEndpoint":{"browseId":"UC3333333333333333333333","browseEndpointContextSupportedConfigs":{"browseEndpointContextMusicConfig":{"pageType":"MUSIC_PAGE_TYPE_ARTIST"}}}}},
                    {"text":" • "},
                    {"text":"3:10"}
                ]""",
            ),
        )
        assertEquals("Tyler, The Creator", tylerMeta.artist)
        assertEquals(listOf("Tyler, The Creator"), tylerMeta.linkedArtists)
        assertEquals(
            "earfquake12" to true,
            Discovery.pickBestMatchingCandidate(
                candidates = listOf(
                    Discovery.rankedTrackCandidate(
                        videoId = "earfquake12",
                        artist = tylerMeta.artist,
                        title = "EARFQUAKE",
                        durationSec = 190,
                        linkedArtists = tylerMeta.linkedArtists,
                    ),
                ),
                cleanArtist = "",
                cleanTitle = "EARFQUAKE",
                expectedDurationSec = 0,
            ),
        )
        // Three-artist lead-position mismatch must reject symmetrically in both directions.
        assertFalse(Identity.isStrongMatch("A, B feat. C", "Song", "A", "B, A, C - Song", 200, 200))
        assertFalse(Identity.isStrongMatch("A", "B, A, C - Song", "A, B feat. C", "Song", 200, 200))
        assertTrue(Identity.isStrongMatch("A, B feat. C", "Song", "A", "A, B, C - Song", 200, 200))
        assertTrue(Identity.isStrongMatch("A", "A, B, C - Song", "A, B feat. C", "Song", 200, 200))
        // Consecutive X tokens and title-only multi-artist candidates must match native rules.
        assertTrue(Identity.isStrongMatch("Lil Nas X x Billy Ray Cyrus", "Old Town Road", "Lil Nas X, Billy Ray Cyrus", "Old Town Road", 157, 157))
        assertFalse(Identity.isStrongMatch("", "Bad Blood", "Taylor Swift, Kendrick Lamar", "Bad Blood", 200, 0))
        // Radio shortBylineText containing only a non-artist nav link must not resurrect rejected text,
        // and mixed artist+non-artist segments must drop the non-artist link piece.
        val navLinkRadioJson = """
            {
              "contents": [
                {
                  "playlistPanelVideoRenderer": {
                    "videoId": "radNav12345",
                    "title": { "runs": [ { "text": "Song" } ] },
                    "lengthText": { "runs": [ { "text": "3:20" } ] },
                    "shortBylineText": {
                      "runs": [
                        { "text": "V", "navigationEndpoint": { "watchPlaylistEndpoint": { "playlistId": "OLAK5uy_test" } } }
                      ]
                    },
                    "longBylineText": {
                      "runs": [
                        { "text": "Real Artist", "navigationEndpoint": { "browseEndpoint": { "browseId": "UC1111111111111111111111", "browseEndpointContextSupportedConfigs": { "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" } } } } },
                        { "text": " Mix", "navigationEndpoint": { "watchPlaylistEndpoint": { "playlistId": "OLAK5uy_test" } } }
                      ]
                    }
                  }
                }
              ]
            }
        """.trimIndent()
        val navRadioTracks = ExternalDiscoveryApi.parseYouTubeRadioNext(navLinkRadioJson)
        assertEquals(1, navRadioTracks.size)
        assertEquals("Real Artist", navRadioTracks[0].artist)
        assertTrue(
            Identity.isStrongMatch(
                "Kendrick Lamar, Taylor Swift",
                "Taylor Swift feat. Kendrick Lamar - Bad Blood",
                "Taylor Swift",
                "Taylor Swift - Bad Blood (feat. Kendrick Lamar)",
                200,
                200,
            ),
        )
        assertTrue(
            Identity.isStrongMatch(
                "Kendrick Lamar, Taylor Swift",
                "Taylor Swift feat. Kendrick Lamar - Bad Blood",
                "",
                "Taylor Swift - Bad Blood (feat. Kendrick Lamar)",
                200,
                200,
            ),
        )
        assertFalse(
            Identity.isStrongMatch(
                "",
                "Bad Blood (feat. Kendrick Lamar)",
                "Taylor Swift feat. Kendrick Lamar & Another Guest",
                "Bad Blood",
                200,
                200,
            ),
        )
        assertFalse(
            Identity.isStrongMatch(
                "",
                "Bad Blood (feat. Kendrick Lamar)",
                "Taylor Swift, Kendrick Lamar, Another Guest",
                "Bad Blood (feat. Kendrick Lamar)",
                200,
                200,
            ),
        )
        assertTrue(Identity.isStrongMatch("Pink Floyd", "Echoes", "Pink Floyd", "Echoes", 1412, 0))
        assertTrue(Identity.isStrongMatch("The Beatles", "Her Majesty", "The Beatles", "Her Majesty", 23, 0))
        assertFalse(Identity.isStrongMatch("Artist", "Song (Mono)", "Artist", "Song (Stereo)", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Song (Mono)", "Artist", "Song (Mono)", 200, 200))
        assertFalse(Identity.isStrongMatch("Artist", "Song (Single Version)", "Artist", "Song (Album Version)", 200, 200))
        assertTrue(Identity.isStrongMatch("Artist", "Song (Single Version)", "Artist", "Song (Single Version)", 200, 200))
        assertTrue(Identity.isStrongMatch("Years & Years", "King", "Years & Years - Topic", "King", 215, 215))
        // HLS master variant selection must skip low-bandwidth video-only variants and pick audio-bearing variants.
        val videoOnlyMaster = """
            #EXTM3U
            #EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="avc1.42c01e"
            video_only.m3u8
            #EXT-X-STREAM-INF:BANDWIDTH=256000,CODECS="mp4a.40.2"
            audio_aac.m3u8
        """.trimIndent()
        assertEquals(
            "https://cdn.example/hls/audio_aac.m3u8",
            Cache.resolveHlsMasterAudioPlaylistUrl(videoOnlyMaster, "https://cdn.example/hls/master.m3u8"),
        )
        val dvSupplementalMaster = """
            #EXTM3U
            #EXT-X-STREAM-INF:BANDWIDTH=512000,SUPPLEMENTAL-CODECS="dvh1.05.06",CODECS="avc1.640028,mp4a.40.2"
            dv_muxed.m3u8
        """.trimIndent()
        assertEquals(
            "https://cdn.example/hls/dv_muxed.m3u8",
            Cache.resolveHlsMasterAudioPlaylistUrl(dvSupplementalMaster, "https://cdn.example/hls/master.m3u8"),
        )
        val silentOnlyMaster = """
            #EXTM3U
            #EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="avc1.42c01e"
            video_only.m3u8
        """.trimIndent()
        assertEquals(
            null,
            Cache.resolveHlsMasterAudioPlaylistUrl(silentOnlyMaster, "https://cdn.example/hls/master.m3u8"),
        )
        assertFalse(Identity.isStrongMatch("Bach", "Suite Part V", "Bach", "Suite Part X", 200, 200))
        assertTrue(Identity.isStrongMatch("Bach", "Suite Part V", "Bach", "Suite Part V", 200, 200))
        assertFalse(Identity.isStrongMatch("Bach", "Suite (Part A - Remastered)", "Bach", "Suite (Part B - Remastered)", 200, 200))
        assertTrue(Identity.isStrongMatch("Kendrick Lamar", "i", "Kendrick Lamar", "i", 232, 232))
        assertFalse(Identity.isStrongMatch("Kendrick Lamar", "i", "Kendrick Lamar", "u", 232, 232))
        assertTrue(Identity.isStrongMatch("Artist", "A", "Artist", "A", 180, 180))
        assertFalse(Identity.isStrongMatch("Artist", "A", "Artist", "B", 180, 180))
        assertTrue(Identity.isStrongMatch("V", "Slow Dancing", "V", "Slow Dancing", 187, 187))
        assertFalse(Identity.isStrongMatch("V", "Slow Dancing", "DJ V", "Slow Dancing", 187, 187))
        assertFalse(Identity.isStrongMatch("V", "Slow Dancing", "Other Performer", "Slow Dancing", 187, 187))
        assertFalse(Identity.isStrongMatch("Linkin Park", "Faint", "Other Performer", "Linkin Park - Faint", 162, 162))
    }

    @Test
    fun trackMatchVerifierRejectsUnrelatedVideosAndCovers() {
        // Must reject unrelated drum solo and M.I.A. for Mike Linden - Paper Planes II: 1903.
        assertFalse(
            TrackMatchVerifier.isStrongMatch(
                targetArtist = "Mike Linden",
                targetTitle = "Paper Planes II: 1903",
                candArtist = "JPBouvet",
                candTitle = "JP Bouvet - 7/8 Drum Solo from Mike Linden's \"Bubble & Squeak\"",
                candDurationSec = 180,
            ),
        )
        assertFalse(
            TrackMatchVerifier.isStrongMatch(
                targetArtist = "Mike Linden",
                targetTitle = "Paper Planes II: 1903",
                candArtist = "M.I.A.",
                candTitle = "M.I.A. - Paper Planes (Official Video)",
                candDurationSec = 205,
            ),
        )
        // Must accept authentic SoundCloud / Odysee uploads matching artist + title.
        assertTrue(
            TrackMatchVerifier.isStrongMatch(
                targetArtist = "System of a Down",
                targetTitle = "Chop Suey!",
                candArtist = "Patrick Drummer",
                candTitle = "System of a down - Chop Suey",
                candDurationSec = 212,
            ),
        )
        assertTrue(
            TrackMatchVerifier.isStrongMatch(
                targetArtist = "System of a Down",
                targetTitle = "Chop Suey!",
                candArtist = "",
                candTitle = "System of a Down Chop Suey (HD Rip)",
                candDurationSec = 210,
            ),
        )
        // Must reject covers/remixes unless requested.
        assertFalse(
            TrackMatchVerifier.isStrongMatch(
                targetArtist = "Daft Punk",
                targetTitle = "One More Time",
                candArtist = "Sury Have Dubz",
                candTitle = "Daft Punk - One More Time (Sury Have Dubz Remix)",
                candDurationSec = 332,
            ),
        )
        // Bandcamp matches with the strict artist field. Must reject short titles with extra words,
        // 1-word substitutions, and part/Roman numeral mismatches.
        assertFalse(
            bandcampMatches(
                targetArtist = "Edward Sharpe",
                targetTitle = "Home",
                candArtist = "Edward Sharpe",
                candTitle = "Take Me Home Tonight",
                candDurationSec = 220,
            ),
        )
        assertFalse(
            bandcampMatches(
                targetArtist = "Daft Punk",
                targetTitle = "One More Time",
                candArtist = "Daft Punk",
                candTitle = "One More Night",
                candDurationSec = 220,
            ),
        )
        assertFalse(
            bandcampMatches(
                targetArtist = "Mike Linden",
                targetTitle = "Paper Planes",
                candArtist = "Mike Linden",
                candTitle = "Paper Planes II: 1903",
                candDurationSec = 349,
            ),
        )
        assertFalse(
            bandcampMatches(
                targetArtist = "Mike Linden",
                targetTitle = "Paper Planes I: Kites",
                candArtist = "Mike Linden",
                candTitle = "Paper Planes II: 1903",
                candDurationSec = 349,
            ),
        )
        // Contraction "I'm" must not be mistaken for Roman numeral Part I.
        assertTrue(
            bandcampMatches(
                targetArtist = "Jason Mraz",
                targetTitle = "I'm Yours",
                candArtist = "Jason Mraz",
                candTitle = "Im Yours",
                candDurationSec = 242,
            ),
        )
        // Artist tokens cannot satisfy missing title tokens; strict artist field rejects tribute/different bands.
        assertFalse(
            bandcampMatches(
                targetArtist = "System of a Down",
                targetTitle = "System",
                candArtist = "System of a Down",
                candTitle = "Toxicity",
                candDurationSec = 219,
            ),
        )
        assertFalse(
            bandcampMatches(
                targetArtist = "Tool",
                targetTitle = "Schism",
                candArtist = "Tool Shed",
                candTitle = "Schism",
                candDurationSec = 406,
            ),
        )
        for (variant in listOf(
            "Chop Suey (Acoustic)",
            "Chop Suey (Live at Reading)",
            "Chop Suey (Cover)",
            "Chop Suey (Demo)",
            "Chop Suey (8-Bit Lullaby)",
        )) {
            assertFalse(
                "Expected rejection for $variant",
                bandcampMatches(
                    targetArtist = "System of a Down",
                    targetTitle = "Chop Suey!",
                    candArtist = "System of a Down",
                    candTitle = variant,
                    candDurationSec = 210,
                ),
            )
        }
        // Duration mismatch guard rejects wildly different track runtimes when expected duration is known.
        assertFalse(
            bandcampMatches(
                targetArtist = "Mike Linden",
                targetTitle = "Paper Planes II: 1903",
                candArtist = "Mike Linden",
                candTitle = "Paper Planes II: 1903",
                candDurationSec = 110,
                expectedDurationSec = 349,
            ),
        )
    }

    /** True when a one-track Bandcamp page by [candArtist] resolves for the target track. */
    private fun bandcampMatches(
        targetArtist: String,
        targetTitle: String,
        candArtist: String,
        candTitle: String,
        candDurationSec: Int,
        expectedDurationSec: Int = 0,
    ): Boolean {
        val track = org.json.JSONObject()
            .put("title", candTitle)
            .put("duration", candDurationSec)
            .put("file", org.json.JSONObject().put("mp3-128", "https://t4.bcbits.com/stream/track"))
        val page = org.json.JSONObject()
            .put("artist", candArtist)
            .put("trackinfo", org.json.JSONArray().put(track))
        val html = """<html><head><script data-tralbum="${page.toString().replace("&", "&amp;").replace("\"", "&quot;")}"></script></head></html>"""
        return ExternalDiscoveryApi.parseBandcampTralbumStream(
            pageHtml = html,
            targetArtist = targetArtist,
            targetTitle = targetTitle,
            expectedDurationSec = expectedDurationSec,
        ) != null
    }

    @Test
    fun parseBandcampTralbumExtractsDirectMp3StreamForMatchingTrack() {
        val rawJson = """{"artist":"Mike Linden","trackinfo":[""" +
            """{"title":"Paper Planes I: Kites","duration":240.5,"file":{"mp3-128":"https://t4.bcbits.com/stream/kites?token=1"}},""" +
            """{"title":"Paper Planes II: 1903","duration":349.135,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903?token=2&amp=ok"}}""" +
            """]}"""
        val escaped = rawJson
            .replace("&", "&amp;")
            .replace("\"", "&quot;")
        val html = """<html><head><script data-tralbum="$escaped"></script></head></html>"""

        val resolved = ExternalDiscoveryApi.parseBandcampTralbumStream(
            pageHtml = html,
            targetArtist = "Mike Linden",
            targetTitle = "Paper Planes II: 1903",
            pageUrl = "https://mikelinden.bandcamp.com/album/bubble-squeak",
        )
        assertNotNull(resolved)
        assertEquals(AudioStreamSource.BANDCAMP.id, resolved?.source)
        assertEquals("audio/mpeg", resolved?.contentType)
        assertFalse(resolved?.isHls == true)
        assertEquals("https://t4.bcbits.com/stream/1903?token=2&amp=ok", resolved?.streamUrl)
        assertEquals(349_135L, resolved?.durationMs)

        // Must return null when target track is absent from the tralbum payload.
        val missing = ExternalDiscoveryApi.parseBandcampTralbumStream(
            pageHtml = html,
            targetArtist = "Mike Linden",
            targetTitle = "Completely Different Song",
        )
        assertEquals(null, missing)

        // Must return null when artist metadata is blank (never substitute targetArtist).
        val noArtistHtml = """<html><head><script data-tralbum="${
            """{"artist":"","trackinfo":[{"title":"Paper Planes II: 1903","duration":349.135,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]}"""
                .replace("\"", "&quot;")
        }"></script></head></html>"""
        assertEquals(
            null,
            ExternalDiscoveryApi.parseBandcampTralbumStream(
                pageHtml = noArtistHtml,
                targetArtist = "Mike Linden",
                targetTitle = "Paper Planes II: 1903",
            ),
        )
    }

    // Loaded by name: CI proof runs this file against the base revision, where only an assertion failure proves the bug.
    private object ByName {
        fun type(name: String): Class<*> =
            runCatching { Class.forName(name) }.getOrNull().also { assertNotNull("$name exists", it) }!!

        fun instance(name: String): Any = type(name).getField("INSTANCE").get(null)

        fun call(target: Any, name: String, vararg args: Any?): Any? {
            val method = target.javaClass.declaredMethods.firstOrNull {
                !it.isSynthetic && it.parameterCount == args.size && (it.name == name || it.name.startsWith("$name$"))
            }
            assertNotNull("${target.javaClass.simpleName}.$name exists", method)
            method!!.isAccessible = true
            return try {
                method.invoke(target, *args)
            } catch (e: java.lang.reflect.InvocationTargetException) {
                throw e.targetException
            }
        }

        fun get(target: Any, property: String): Any? = call(target, "get" + property.replaceFirstChar { it.uppercase() })
    }

    private object Identity {
        private fun matcher() = ByName.instance("com.peartube.app.TrackIdentityMatcher")

        fun isStrongMatch(
            targetArtist: String,
            targetTitle: String,
            candArtist: String,
            candTitle: String,
            candDurationSec: Int = 0,
            expectedDurationSec: Int = 0,
        ): Boolean = ByName.call(
            matcher(), "isStrongMatch", targetArtist, targetTitle, candArtist, candTitle, candDurationSec, expectedDurationSec,
        ) as Boolean

        fun resolvedDurationMatches(resolvedDurSec: Int, expectedDurationSec: Int, exactPunctTitle: Boolean = true): Boolean =
            ByName.call(matcher(), "resolvedDurationMatches", resolvedDurSec, expectedDurationSec, exactPunctTitle) as Boolean
    }

    private object Cache {
        fun resolveHlsMasterAudioPlaylistUrl(playlistText: String, baseUrl: String): String? =
            ByName.call(AudioStreamCache.Companion, "resolveHlsMasterAudioPlaylistUrl", playlistText, baseUrl) as String?

        fun sniffAssembledMediaContentType(file: File, fallback: String = "audio/mp4"): String =
            ByName.call(AudioStreamCache.Companion, "sniffAssembledMediaContentType", file, fallback) as String

        fun isCompletedHlsVodPlaylist(playlistText: String): Boolean =
            ByName.call(AudioStreamCache.Companion, "isCompletedHlsVodPlaylist", playlistText) as Boolean

        fun isDisabledThirdPartySource(source: String, url: String = ""): Boolean =
            ByName.call(AudioStreamCache.Companion, "isDisabledThirdPartySource", source, url) as Boolean

        fun isCached(cache: AudioStreamCache, cacheKey: String, requireVerifiedSource: Boolean): Boolean =
            ByName.call(cache, "isCached", cacheKey, requireVerifiedSource) as Boolean

        fun getCachedFile(cache: AudioStreamCache, cacheKey: String, requireVerifiedSource: Boolean): File? =
            ByName.call(cache, "getCachedFile", cacheKey, requireVerifiedSource) as File?

        fun evictIfUnverified(cache: AudioStreamCache, cacheKey: String) {
            ByName.call(cache, "evictIfUnverified", cacheKey)
        }
    }

    private object Player {
        fun sanitizePersistedStreamUrl(track: TrackItem): String =
            ByName.call(MusicPlayerController.Companion, "sanitizePersistedStreamUrl", track) as String
    }

    private data class ArtistMeta(val artist: String, val linkedArtists: List<String>)

    private object Discovery {
        fun rankedTrackCandidate(
            videoId: String,
            artist: String,
            title: String,
            durationSec: Int,
            linkedArtists: List<String> = emptyList(),
        ): Any = ByName.type("com.peartube.app.ExternalDiscoveryApi\$RankedTrackCandidate").declaredConstructors
            .first { it.parameterCount == 5 }
            .newInstance(videoId, artist, title, durationSec, linkedArtists)

        @Suppress("UNCHECKED_CAST")
        fun pickBestMatchingCandidate(
            candidates: List<Any>,
            cleanArtist: String,
            cleanTitle: String,
            expectedDurationSec: Int,
        ): Pair<String, Boolean>? = ByName.call(
            ExternalDiscoveryApi, "pickBestMatchingCandidate", candidates, cleanArtist, cleanTitle, expectedDurationSec,
        ) as Pair<String, Boolean>?

        fun isAcceptableResolvedAudioStream(
            stream: ResolvedAudioStream,
            metadataDerived: Boolean,
            expectedDurationSec: Int,
            exactPunctTitle: Boolean = false,
        ): Boolean = ByName.call(
            ExternalDiscoveryApi, "isAcceptableResolvedAudioStream", stream, metadataDerived, expectedDurationSec, exactPunctTitle,
        ) as Boolean

        fun buildResolvedAudioCacheKey(videoId: String, artist: String, title: String, expectedDurationSec: Int): String =
            ByName.call(ExternalDiscoveryApi, "buildResolvedAudioCacheKey", videoId, artist, title, expectedDurationSec) as String

        fun parseYtmSongFromRow(
            r: org.json.JSONObject,
            videoId: String,
            rawTitle: String,
            thumb: String,
            defaultArtist: String = "",
            defaultAlbum: String = "",
        ): YtmSongItem? = ByName.call(
            ExternalDiscoveryApi, "parseYtmSongFromRow", r, videoId, rawTitle, thumb, defaultArtist, defaultAlbum,
        ) as YtmSongItem?

        @Suppress("UNCHECKED_CAST")
        fun extractYtmArtistMeta(runs: org.json.JSONArray): ArtistMeta {
            val meta = ByName.call(ExternalDiscoveryApi, "extractYtmArtistMeta", runs)!!
            return ArtistMeta(ByName.get(meta, "artist") as String, ByName.get(meta, "linkedArtists") as List<String>)
        }
    }
}
