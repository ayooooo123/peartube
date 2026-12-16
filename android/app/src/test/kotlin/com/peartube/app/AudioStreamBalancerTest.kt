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
    fun circuitBreakerCoolsDownBotBlockedYouTubeAndOrdersHealthyFallbacks() {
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

        // Default healthy fallback order: Bandcamp -> SoundCloud -> Audius -> Odysee.
        assertEquals(
            listOf(
                AudioStreamSource.BANDCAMP,
                AudioStreamSource.SOUNDCLOUD,
                AudioStreamSource.AUDIUS,
                AudioStreamSource.ODYSEE,
            ),
            AudioStreamBalancer.orderedFallbackSources(nowMs = t0),
        )

        // Record a SoundCloud success + Audius consecutive failures -> SoundCloud promoted first, Audius cooled down.
        AudioStreamBalancer.recordSuccess(AudioStreamSource.SOUNDCLOUD)
        AudioStreamBalancer.recordFailure(AudioStreamSource.AUDIUS, nowMs = t0)
        AudioStreamBalancer.recordFailure(AudioStreamSource.AUDIUS, nowMs = t0)
        assertEquals(
            listOf(AudioStreamSource.SOUNDCLOUD, AudioStreamSource.BANDCAMP, AudioStreamSource.ODYSEE),
            AudioStreamBalancer.orderedFallbackSources(nowMs = t0 + 1_000L),
        )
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
            // Encrypted playlists must be rejected cleanly.
            assertTrue(
                AudioStreamCache.parseHlsVodAudioPlaylist(
                    "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k.key\"\nseg0.ts\n",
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

    @Test
    fun raceFirstAudioStreamReturnsFastestWinnerAndCancelsSlowerSources() = runBlocking {
        val fastStream = ResolvedAudioStream(
            videoId = "",
            streamUrl = "https://t4.bcbits.com/stream/fast",
            durationMs = 349_135L,
            userAgent = "",
            watchUrl = "https://mikelinden.bandcamp.com/track/paper-planes-ii-1903",
            source = AudioStreamSource.BANDCAMP.id,
            contentType = "audio/mpeg",
        )
        val t0 = System.currentTimeMillis()
        val winner = ExternalDiscoveryApi.raceFirstAudioStream(
            listOf(
                {
                    kotlinx.coroutines.delay(5_000L)
                    null
                },
                {
                    kotlinx.coroutines.delay(40L)
                    fastStream
                },
                {
                    kotlinx.coroutines.delay(5_000L)
                    null
                },
            ),
        )
        val elapsed = System.currentTimeMillis() - t0
        assertEquals(fastStream, winner)
        assertTrue("Expected fast parallel race (< 1500ms), took ${elapsed}ms", elapsed < 1_500L)
    }

    @Test
    fun parseDiscoverAudioOutcomeMapsUnifiedEnginePayload() {
        val payload = org.json.JSONObject()
            .put("source", "bandcamp")
            .put("streamUrl", "https://t4.bcbits.com/stream/1903")
            .put("watchUrl", "https://mikelinden.bandcamp.com/track/paper-planes-ii-1903")
            .put("videoId", "")
            .put("durationMs", 349135L)
            .put("userAgent", "Mozilla/5.0")
            .put("contentType", "audio/mpeg")
            .put("isHls", false)
            .put("networkBlocked", false)

        val outcome = ExternalDiscoveryApi.parseDiscoverAudioOutcome(payload)
        assertNotNull(outcome.stream)
        assertEquals("bandcamp", outcome.stream?.source)
        assertEquals("https://t4.bcbits.com/stream/1903", outcome.stream?.streamUrl)
        assertEquals("audio/mpeg", outcome.stream?.contentType)
        assertEquals(349135L, outcome.stream?.durationMs)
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
}
