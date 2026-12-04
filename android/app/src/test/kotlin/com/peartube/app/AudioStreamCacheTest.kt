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
}
