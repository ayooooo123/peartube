package com.peartube.app

import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class GlobalRadioFastStartTest {

    @After
    fun tearDown() {
        ExternalDiscoveryApi.clearnetRequestHook = null
        ExternalDiscoveryApi.configureLocalMeta(null, false)
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
    }

    private fun trackItem(videoId: String, artist: String, title: String): TrackItem {
        val key = "ext:global-radio:$videoId"
        return TrackItem(
            entry = Entry(
                key = key,
                id = key,
                title = title,
                size = 0L,
                sha256 = "",
                local = false,
                streamUrl = "",
                music = MusicMeta(title = title, artist = artist),
            ),
            title = title,
            artist = artist,
            album = "Single",
            albumKey = "",
            hue = 180,
            seed = videoId.hashCode().toLong(),
            externalVideoId = videoId,
            externalStreamSource = GLOBAL_RADIO_SOURCE_LABEL,
        )
    }

    private fun candidate(videoId: String, artist: String, title: String, seed: RadioSeed, rank: Int): RadioCandidate =
        RadioCandidate(
            suggestion = RadioTrackSuggestion(
                videoId = videoId,
                title = title,
                artist = artist,
                album = "Single",
                durationSecs = 210,
                artUrl = "https://img.example/$videoId.jpg",
            ),
            sourceSeed = seed,
            rankInPool = rank,
        )

    @Test
    fun extractSwVisitorDataParsesCgsAndCgtUrlEncodedVisitorIdsFromSwJsData() {
        val cgtTail = "A".repeat(428)
        val cgtToken = "Cgt6X2J5dGVzX3Rva2Vu%2B${cgtTail}%3D%3D"
        val cgtPayload = ")]}'\n[[[\"wrb.fr\",\"\",null,null,null,[\"$cgtToken\",\"en\",\"US\"]]]]"
        assertEquals(cgtToken, ExternalDiscoveryApi.extractSwVisitorData(cgtPayload))

        val cgsTail = "B".repeat(430)
        val cgsToken = "Cgs9X2xpdmVfdG9rZW4_${cgsTail}%2Fabc%3D"
        val cgsPayload = ")]}'\n[[[\"wrb.fr\",\"\",null,null,null,[\"$cgsToken\",\"en\",\"US\"]]]]"
        assertEquals(cgsToken, ExternalDiscoveryApi.extractSwVisitorData(cgsPayload))
    }

    @Test
    fun cancellableHttpAbortsStalledGetAndPostAndClosesClientSocket() = runBlocking {
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        val getClosedLatch = CountDownLatch(1)
        val postClosedLatch = CountDownLatch(1)
        val acceptThread = Thread {
            while (running.get()) {
                val client = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    client.use { sock ->
                        sock.soTimeout = 10_000
                        val input = sock.getInputStream()
                        val reqBuf = StringBuilder()
                        var isPost = false
                        var contentLength = 0
                        // Read until end of HTTP request headers so POST body is also drained,
                        // then block waiting for client EOF/close without writing any response.
                        while (true) {
                            val b = runCatching { input.read() }.getOrDefault(-1)
                            if (b < 0) break
                            reqBuf.append(b.toChar())
                            if (reqBuf.endsWith("\r\n\r\n")) {
                                val headerText = reqBuf.toString()
                                isPost = headerText.startsWith("POST ")
                                val clLine = headerText.lines().firstOrNull {
                                    it.startsWith("Content-Length:", ignoreCase = true)
                                }
                                contentLength = clLine?.substringAfter(':')?.trim()?.toIntOrNull() ?: 0
                                repeat(contentLength) {
                                    if (runCatching { input.read() }.getOrDefault(-1) < 0) return@repeat
                                }
                                break
                            }
                        }
                        // Block until client disconnects (read() == -1 or SocketException).
                        while (true) {
                            val b = try {
                                input.read()
                            } catch (_: Exception) {
                                -1
                            }
                            if (b < 0) break
                        }
                        if (isPost) postClosedLatch.countDown() else getClosedLatch.countDown()
                    }
                }.apply {
                    isDaemon = true
                    start()
                }
            }
        }.apply {
            isDaemon = true
            start()
        }

        try {
            val baseUrl = "http://127.0.0.1:${server.localPort}"

            val getStart = System.currentTimeMillis()
            val getResult = withTimeoutOrNull(250L) {
                ExternalDiscoveryApi.httpGetText(
                    url = "$baseUrl/stall-get",
                    headers = emptyMap(),
                    connectTimeoutMs = 5_000,
                    readTimeoutMs = 10_000,
                )
            }
            val getElapsed = System.currentTimeMillis() - getStart
            assertNull(getResult)
            assertTrue("Expected cancellable GET to abort well before 10s readTimeout, took ${getElapsed}ms", getElapsed < 1_500L)
            assertTrue(
                "Expected mock server to observe GET client socket close within 1s after cancellation",
                getClosedLatch.await(1_000L, TimeUnit.MILLISECONDS),
            )

            val postStart = System.currentTimeMillis()
            val postResult = withTimeoutOrNull(250L) {
                ExternalDiscoveryApi.httpPostText(
                    url = "$baseUrl/stall-post",
                    body = "{}",
                    headers = mapOf("Content-Type" to "application/json"),
                    connectTimeoutMs = 5_000,
                    readTimeoutMs = 10_000,
                )
            }
            val postElapsed = System.currentTimeMillis() - postStart
            assertNull(postResult)
            assertTrue("Expected cancellable POST to abort well before 10s readTimeout, took ${postElapsed}ms", postElapsed < 1_500L)
            assertTrue(
                "Expected mock server to observe POST client socket close within 1s after cancellation",
                postClosedLatch.await(1_000L, TimeUnit.MILLISECONDS),
            )
        } finally {
            running.set(false)
            runCatching { server.close() }
            runCatching { acceptThread.join(500) }
        }
    }

    @Test
    fun searchYouTubeMusicWithSkipLocalMetaBypassesLocalMetaAndP2pOnlyCache() = runBlocking {
        val localHits = AtomicInteger(0)
        val engineMusicHits = AtomicInteger(0)
        val engineMusicBodies = CopyOnWriteArrayList<String>()
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        val acceptThread = Thread {
            while (running.get()) {
                val client = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    client.use { conn ->
                        conn.soTimeout = 2_000
                        val reader = BufferedReader(InputStreamReader(conn.getInputStream(), Charsets.UTF_8))
                        val requestLine = reader.readLine() ?: return@use
                        var contentLength = 0
                        while (true) {
                            val line = reader.readLine()
                            if (line.isNullOrEmpty()) break
                            if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                            }
                        }
                        val reqBody = if (contentLength > 0) {
                            val chars = CharArray(contentLength)
                            var read = 0
                            while (read < contentLength) {
                                val n = reader.read(chars, read, contentLength - read)
                                if (n <= 0) break
                                read += n
                            }
                            String(chars, 0, read)
                        } else {
                            ""
                        }
                        val body = if (requestLine.startsWith("POST /v1/discover/music ")) {
                            engineMusicHits.incrementAndGet()
                            engineMusicBodies.add(reqBody)
                            """{"mood":"featured","query":"Radiohead","artists":[{"browseId":"UCradiohead","name":"Radiohead"}],"songs":[{"id":"AbCdEf12345","videoId":"AbCdEf12345","title":"Nude","artist":"Radiohead","durationSecs":255}],"albums":[]}"""
                        } else {
                            if (requestLine.contains("/v1/meta/search")) {
                                localHits.incrementAndGet()
                            }
                            """{"hits":[{"id":"mbid-artist-1","title":"Radiohead","subtitle":"Artist"}]}"""
                        }
                        val bodyBytes = body.toByteArray(Charsets.UTF_8)
                        val response = "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/json; charset=utf-8\r\n" +
                            "Content-Length: ${bodyBytes.size}\r\n" +
                            "Connection: close\r\n\r\n"
                        conn.getOutputStream().write(response.toByteArray(Charsets.UTF_8))
                        conn.getOutputStream().write(bodyBytes)
                        conn.getOutputStream().flush()
                    }
                }.apply {
                    isDaemon = true
                    start()
                }
            }
        }.apply {
            isDaemon = true
            start()
        }

        try {
            ExternalDiscoveryApi.configureLocalMeta("http://127.0.0.1:${server.localPort}", failClosed = false)
            // Step 1: default search hits local P2P metadata and populates the P2P-only cache entry.
            val p2pResult = ExternalDiscoveryApi.searchYouTubeMusic("Radiohead", skipLocalMeta = false)
            assertTrue("Expected P2P artist hit", p2pResult.artists.isNotEmpty())
            assertTrue("P2P meta.search never populates YouTube videoId songs", p2pResult.songs.isEmpty())
            val hitsAfterDefault = localHits.get()
            assertTrue("Expected local /v1/meta/search calls, got $hitsAfterDefault", hitsAfterDefault >= 2)

            // Step 2: skipLocalMeta=true must bypass both the P2P-only cache and /v1/meta/search,
            // routing straight to engine POST /v1/discover/music with zero clearnet traffic.
            val clearnetUrls = CopyOnWriteArrayList<String>()
            ExternalDiscoveryApi.clearnetRequestHook = { url -> clearnetUrls.add(url) }
            val engineResult = ExternalDiscoveryApi.searchYouTubeMusic("Radiohead", skipLocalMeta = true)
            assertEquals("skipLocalMeta=true must not call local /v1/meta/search", hitsAfterDefault, localHits.get())
            assertEquals("Expected engine POST /v1/discover/music call", 1, engineMusicHits.get())
            assertTrue("Expected skipLocalMeta:true in payload, got $engineMusicBodies", engineMusicBodies.single().contains("\"skipLocalMeta\":true"))
            assertEquals("AbCdEf12345", engineResult.songs.singleOrNull()?.videoId)
            assertTrue("Expected zero clearnet requests, got $clearnetUrls", clearnetUrls.isEmpty())
        } finally {
            running.set(false)
            runCatching { server.close() }
            runCatching { acceptThread.join(500) }
        }
    }

    @Test
    fun loopbackApiEnforcesReadTimeoutOnMetaRoutesOnlyOverBinaryHrpc() = runBlocking {
        assertTrue(LoopbackApi.shouldEnforceHrpcReadTimeout("meta.search"))
        assertTrue(LoopbackApi.shouldEnforceHrpcReadTimeout("meta.list"))
        assertFalse(LoopbackApi.shouldEnforceHrpcReadTimeout("external.play"))
        assertFalse(LoopbackApi.shouldEnforceHrpcReadTimeout("external.resolve"))
        assertFalse(LoopbackApi.shouldEnforceHrpcReadTimeout("external.save"))

        val bridge = EngineBridge(
            transport = object : EngineTransport {
                override val supportsBinaryRpc: Boolean = true
            },
            onEvent = { _, _ -> },
        )
        ActiveEngineBridge.set(bridge)
        try {
            val api = LoopbackApi { "http://peartube.ipc" }
            val start = System.currentTimeMillis()
            val hits = api.searchMeta(kind = "album", query = "boards of canada", limit = 8, readTimeoutMs = 200)
            val elapsed = System.currentTimeMillis() - start
            assertTrue("Expected empty hits on HRPC timeout", hits.isEmpty())
            assertTrue("Expected HRPC meta.search to time out near 200ms, took ${elapsed}ms", elapsed < 1_500L)
        } finally {
            bridge.fail("test cleanup")
            ActiveEngineBridge.clearIf(bridge)
        }
    }

    @Test
    fun gatherSeedsFastStartStartsEarlyOnFastSeedsAndMergesSlowSeedAsynchronously() = runBlocking {
        val fastSeed1 = RadioSeed(RadioSeedKind.CoreFavorite, artist = "Air", title = "La Femme d'Argent", weight = 4.0)
        val fastSeed2 = RadioSeed(RadioSeedKind.RecentMood, artist = "Zero 7", title = "Destiny", weight = 3.5)
        val slowArtistSeed = RadioSeed(RadioSeedKind.LibraryAnchor, artist = "Caribou", weight = 3.0)

        val lateMerged = CopyOnWriteArrayList<RadioCandidate>()
        val start = System.currentTimeMillis()
        val gathered = GlobalRadioEngine.gatherSeedsFastStart(
            seeds = listOf(fastSeed1, fastSeed2, slowArtistSeed),
            backgroundScope = this,
            softDeadlineMs = 2_000L,
            consensusGraceMs = 100L,
            hardDeadlineMs = 4_000L,
            minInitialSeeds = 2,
            minInitialCandidates = 10,
            fetchSeed = { seed ->
                when (seed) {
                    fastSeed1 -> {
                        delay(20L)
                        (1..6).map { i -> candidate("vidFast100$i", "FastArtistA$i", "Fast Track A$i", seed, i) }
                    }
                    fastSeed2 -> {
                        delay(35L)
                        (1..6).map { i -> candidate("vidFast200$i", "FastArtistB$i", "Fast Track B$i", seed, i) }
                    }
                    else -> {
                        delay(1_400L)
                        (1..4).map { i -> candidate("vidSlow300$i", "SlowArtistC$i", "Slow Track C$i", seed, i) }
                    }
                }
            },
            onLateCandidates = { batch -> lateMerged.addAll(batch) },
        )
        val initialElapsed = System.currentTimeMillis() - start

        assertTrue("Expected fast-start return well before 1400ms slow seed, took ${initialElapsed}ms", initialElapsed < 1_000L)
        assertEquals(12, gathered.initialCandidates.size)
        val lateJob = gathered.lateMergeJob
        assertNotNull("Expected lateMergeJob for remaining slow seed", lateJob)
        lateJob?.join()
        assertEquals(4, lateMerged.size)
        assertTrue(lateMerged.all { it.suggestion.videoId.startsWith("vidSlow300") })
    }

    @Test
    fun gatherSeedsFastStartWaitsPastSoftDeadlineForFirstSlowSeedInsteadOfReturningEmpty() = runBlocking {
        val slowSeedA = RadioSeed(RadioSeedKind.CoreFavorite, artist = "Bonobo", title = "Kerala", weight = 3.5)
        val slowSeedB = RadioSeed(RadioSeedKind.LibraryAnchor, artist = "Four Tet", weight = 3.0)
        val lateMerged = CopyOnWriteArrayList<RadioCandidate>()

        val start = System.currentTimeMillis()
        val gathered = GlobalRadioEngine.gatherSeedsFastStart(
            seeds = listOf(slowSeedA, slowSeedB),
            backgroundScope = this,
            softDeadlineMs = 100L,
            consensusGraceMs = 80L,
            hardDeadlineMs = 3_000L,
            minInitialSeeds = 2,
            minInitialCandidates = 10,
            fetchSeed = { seed ->
                if (seed == slowSeedA) {
                    delay(250L)
                    listOf(candidate("vidSlowA001", "Floating Points", "LesAlpx", seed, 0))
                } else {
                    delay(1_300L)
                    listOf(candidate("vidSlowB001", "Bicep", "Glue", seed, 0))
                }
            },
            onLateCandidates = { batch -> lateMerged.addAll(batch) },
        )
        val elapsed = System.currentTimeMillis() - start

        assertEquals(1, gathered.initialCandidates.size)
        assertEquals("vidSlowA001", gathered.initialCandidates.first().suggestion.videoId)
        assertTrue("Expected immediate return once first slow seed arrived, took ${elapsed}ms", elapsed < 1_000L)
        gathered.lateMergeJob?.join()
        assertEquals(1, lateMerged.size)
        assertEquals("vidSlowB001", lateMerged.first().suggestion.videoId)
    }

    @Test
    fun mergeIntoUpNextInterleavesAfterLeadingUpNextAndDeduplicates() {
        val t0 = trackItem("vidInit0000", "Artist 0", "Track 0")
        val t1 = trackItem("vidInit0001", "Artist 1", "Track 1")
        val t2 = trackItem("vidInit0002", "Artist 2", "Track 2")
        val t3 = trackItem("vidInit0003", "Artist 3", "Track 3")
        val t4 = trackItem("vidInit0004", "Artist 4", "Track 4")
        val initial = MusicQueue.playList(
            state = MusicState(),
            items = listOf(t0, t1, t2, t3, t4),
            startIndex = 0,
            sourceLabel = GLOBAL_RADIO_SOURCE_LABEL,
            shuffleOn = false,
        ).state

        val dupT1 = trackItem("vidInit0001", "Artist 1", "Track 1")
        val late1 = trackItem("vidLate0001", "Related A", "Discovery 1")
        val late2 = trackItem("vidLate0002", "Related B", "Discovery 2")

        val merged = MusicQueue.mergeIntoUpNext(
            state = initial,
            candidates = listOf(dupT1, late1, late2),
            preserveLeadingUpNext = 2,
        )

        val orderedIds = merged.order.map { merged.queue[it].externalVideoId }
        assertEquals(
            listOf(
                "vidInit0000",
                "vidInit0001",
                "vidInit0002",
                "vidLate0001",
                "vidInit0003",
                "vidLate0002",
                "vidInit0004",
            ),
            orderedIds,
        )
        assertEquals("vidInit0000", merged.currentTrack?.externalVideoId)
    }

    @Test
    fun externalStreamRetryPolicyFailsFastOnStartupTimeoutAndPreservesTrackChangeResilience() {
        // Initial startup timeout (>= 6s) fails fast with zero auto-skip cascade.
        assertFalse(
            ExternalStreamRetryPolicy.shouldAutoSkip(
                isExternalStream = true,
                autoSkipDepth = 0,
                upNextCount = 10,
                resolveElapsedMs = 6_500L,
                isInitialStart = true,
            ),
        )
        // Fast per-video rejection allows at most 1 retry on initial startup.
        assertTrue(
            ExternalStreamRetryPolicy.shouldAutoSkip(
                isExternalStream = true,
                autoSkipDepth = 0,
                upNextCount = 10,
                resolveElapsedMs = 350L,
                isInitialStart = true,
            ),
        )
        assertFalse(
            ExternalStreamRetryPolicy.shouldAutoSkip(
                isExternalStream = true,
                autoSkipDepth = 1,
                upNextCount = 10,
                resolveElapsedMs = 350L,
                isInitialStart = true,
            ),
        )
        // Mid-session track transitions allow up to 2 retries on fast rejection.
        assertTrue(
            ExternalStreamRetryPolicy.shouldAutoSkip(
                isExternalStream = true,
                autoSkipDepth = 1,
                upNextCount = 10,
                resolveElapsedMs = 400L,
                isInitialStart = false,
            ),
        )
        assertFalse(
            ExternalStreamRetryPolicy.shouldAutoSkip(
                isExternalStream = true,
                autoSkipDepth = 2,
                upNextCount = 10,
                resolveElapsedMs = 400L,
                isInitialStart = false,
            ),
        )
        // Mid-session track transitions allow 1 retry on a transient timeout so endless radio survives,
        // then stop if the second consecutive track also times out.
        assertTrue(
            ExternalStreamRetryPolicy.shouldAutoSkip(
                isExternalStream = true,
                autoSkipDepth = 0,
                upNextCount = 10,
                resolveElapsedMs = 8_000L,
                isInitialStart = false,
            ),
        )
        assertFalse(
            ExternalStreamRetryPolicy.shouldAutoSkip(
                isExternalStream = true,
                autoSkipDepth = 1,
                upNextCount = 10,
                resolveElapsedMs = 8_000L,
                isInitialStart = false,
            ),
        )
    }

    @Test
    fun discoverMusicBoundsLocalMetaListTimeoutBeforeClearnetFallback() = runBlocking {
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        val openSockets = CopyOnWriteArrayList<java.net.Socket>()
        val engineMusicHits = AtomicInteger(0)
        val acceptThread = Thread {
            while (running.get()) {
                val client = runCatching { server.accept() }.getOrNull() ?: break
                openSockets.add(client)
                Thread {
                    val reader = BufferedReader(InputStreamReader(client.getInputStream(), Charsets.UTF_8))
                    val reqLine = runCatching { reader.readLine() }.getOrNull().orEmpty()
                    if (reqLine.startsWith("POST /v1/discover/music ")) {
                        engineMusicHits.incrementAndGet()
                        var cl = 0
                        while (true) {
                            val line = runCatching { reader.readLine() }.getOrNull()
                            if (line.isNullOrEmpty()) break
                            if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                cl = line.substringAfter(':').trim().toIntOrNull() ?: 0
                            }
                        }
                        if (cl > 0) runCatching { reader.skip(cl.toLong()) }
                        val body = """{"mood":"featured","query":"","artists":[{"name":"Miles Davis","genre":"Jazz","artUrl":""}],"songs":[],"albums":[]}"""
                        val bytes = body.toByteArray(Charsets.UTF_8)
                        val hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                        runCatching {
                            client.getOutputStream().write(hdr.toByteArray(Charsets.UTF_8))
                            client.getOutputStream().write(bytes)
                            client.getOutputStream().flush()
                            client.close()
                        }
                    }
                    // Otherwise intentionally hold connection open without replying to simulate a stalled P2P meta list query.
                }.apply {
                    isDaemon = true
                    start()
                }
            }
        }.apply {
            isDaemon = true
            start()
        }

        try {
            ExternalDiscoveryApi.configureLocalMeta("http://127.0.0.1:${server.localPort}", failClosed = false)
            val clearnetUrls = CopyOnWriteArrayList<String>()
            ExternalDiscoveryApi.clearnetRequestHook = { url -> clearnetUrls.add(url) }
            val startMs = System.currentTimeMillis()
            val result = ExternalDiscoveryApi.discoverMusic("featured")
            val elapsedMs = System.currentTimeMillis() - startMs

            assertEquals("Expected engine POST /v1/discover/music fallback after stalled meta list", 1, engineMusicHits.get())
            assertEquals("Miles Davis", result.artists.singleOrNull()?.name)
            assertTrue("Expected zero clearnet requests, got $clearnetUrls", clearnetUrls.isEmpty())
            assertTrue(
                "Expected bounded P2P meta list timeout (~1.2s) instead of 10s stall, took ${elapsedMs}ms",
                elapsedMs < 4_000L,
            )
        } finally {
            ExternalDiscoveryApi.clearnetRequestHook = null
            ExternalDiscoveryApi.configureLocalMeta(null, failClosed = false)
            running.set(false)
            openSockets.forEach { runCatching { it.close() } }
            runCatching { server.close() }
            runCatching { acceptThread.join(500) }
        }
    }
}
