package com.peartube.receiver

import android.app.Application
import androidx.compose.ui.graphics.ImageBitmap
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.ArtGetReq
import com.peartube.shared.ArtGetRes
import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.PearTubeIpcCommands
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.URL
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvRecentWatchThumbnailTest {

    private val samplePngBytes: ByteArray = Base64.getDecoder().decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    )

    @After
    fun tearDown() {
        ExternalDiscoveryApi.clearnetRequestHook = null
        ExternalImageCache.diskReadHook = null
        ExternalImageCache.connectionFactoryForTesting = null
        ExternalImageCache.clearNegativeCache()
        ExternalDiscoveryApi.clearImdbArtUrlCachesForTesting()
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = null, failClosed = false)
    }

    private fun startMockHrpcBridge(
        supportsTitleArt: Boolean = false,
        handler: (ArtGetReq) -> ArtGetRes,
    ): Triple<EngineBridge, CopyOnWriteArrayList<ArtGetReq>, suspend () -> Unit> {
        val received = CopyOnWriteArrayList<ArtGetReq>()
        val stopSignal = CompletableDeferred<Unit>()
        // Completes when EngineBridge.read() attaches its receiver; replies wait for it instead of racing it.
        val client = CompletableDeferred<(ByteArray) -> Unit>()
        val transport = object : EngineTransport {
            override val supportsBinaryRpc: Boolean = true
            override val supportsTitleArt: Boolean = supportsTitleArt

            override suspend fun sendBytes(data: ByteArray) {
                val dec = CompactDecoder(data, 4, data.size)
                if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                val id = dec.uint()
                val cmd = dec.uint()
                dec.uint()
                val body = dec.buffer()
                if (cmd != PearTubeIpcCommands.ART_GET) return
                val req = ArtGetReq.decode(body)
                received += req
                val res = handler(req)
                val enc = CompactEncoder(64 + res.bytes.size)
                enc.uint(BareRpcWire.TYPE_RESPONSE)
                enc.uint(id)
                enc.bool(false)
                enc.uint(0L)
                enc.buffer(res.encode())
                client.await()(BareRpcWire.frame(enc.toByteArray()))
            }

            override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                client.complete(onBytes)
                stopSignal.await()
            }
        }
        val bridge = EngineBridge(transport = transport, onEvent = { _, _ -> })
        val scopeJob = kotlinx.coroutines.CoroutineScope(Dispatchers.IO).launch { bridge.read() }
        ActiveEngineBridge.set(bridge)
        val stop: suspend () -> Unit = {
            ActiveEngineBridge.clearIf(bridge)
            stopSignal.complete(Unit)
            scopeJob.join()
        }
        return Triple(bridge, received, stop)
    }

    @Test
    fun legacyRawDiskCachedThumbnailRecoversRealBitmapAcrossIpcRebaseEvenInFailClosedMode() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-legacy-bitmap-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "0123456789abcdef0123"
        val oldPortUrl = "http://127.0.0.1:41234/v1/discover/thumb/$token"
        val item = TvRecentWatchItem(
            id = "ext:https://rumble.com/v12345-demo.html",
            kind = "external_video",
            title = "Rumble Demo",
            mediaType = "video",
            externalUrl = "https://rumble.com/v12345-demo.html",
            source = "rumble",
            thumbnailUrl = oldPortUrl,
        )
        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)

            // Pre-upgrade build wrote bytes under sha256(oldPortUrl).img.
            File(tempDir, "${ExternalImageCache.sha256Hex(oldPortUrl)}.img").writeBytes(samplePngBytes)

            val (primary, fallback) = TvImageCache.resolveRecentWatchImageUrls(item, "http://peartube.ipc", failClosed = true)
            val legacyUrls = TvImageCache.legacyLoopbackUrlsFor(item)
            assertEquals("http://peartube.ipc/v1/discover/thumb/$token", primary)
            assertEquals("", fallback)
            assertEquals(listOf(oldPortUrl), legacyUrls)

            val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) {
                ArtGetRes(false, "", "", ByteArray(0))
            }
            try {
                val loaded = ExternalImageCache.load(
                    rawUrl = primary,
                    maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                    maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                    opaque = false,
                    legacyCacheUrls = legacyUrls,
                )
                assertNotNull("Expected real ImageBitmap recovered from pre-upgrade raw disk file", loaded)
                assertEquals(1, loaded?.width)
                assertEquals(1, loaded?.height)
                assertEquals("Disk hit must not call engine artGet", emptyList<ArtGetReq>(), received.toList())
                assertTrue("Canonical file must be migrated on disk", ExternalImageCache.diskFileFor(primary)?.isFile == true)
            } finally {
                stop()
            }
        } finally {
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun relativeSavedWatchRecordRecoversPreUpgradeRawDiskBitmapAcrossIpcRebase() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-relative-legacy-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "99887766554433221100"
        val oldOrigin = "http://127.0.0.1:43125"
        val relativeThumbPath = "/v1/discover/thumb/$token"
        val oldRawUrl = "$oldOrigin$relativeThumbPath"
        // Real TvModel.kt records watch.thumbnail verbatim as a relative `/v1/discover/thumb/<token>` path.
        val relativeItem = TvRecentWatchItem(
            id = "ext:https://rumble.com/v99887-relative.html",
            kind = "external_video",
            title = "Relative Path Demo",
            mediaType = "video",
            externalUrl = "https://rumble.com/v99887-relative.html",
            source = "rumble",
            thumbnailUrl = relativeThumbPath,
        )
        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            // Simulate a prior run that journaled its loopback origin in loopback-origins.txt
            // alongside a pre-upgrade raw-URL disk cache file.
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = oldOrigin, failClosed = false)
            File(tempDir, "${ExternalImageCache.sha256Hex(oldRawUrl)}.img").writeBytes(samplePngBytes)

            // Simulate app restart & upgrade onto http://peartube.ipc in fail-closed mode.
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)

            val (primary, fallback) = TvImageCache.resolveRecentWatchImageUrls(
                item = relativeItem,
                apiUrl = "http://peartube.ipc",
                failClosed = true,
            )
            val legacyUrls = TvImageCache.legacyLoopbackUrlsFor(relativeItem)
            assertEquals("http://peartube.ipc$relativeThumbPath", primary)
            assertEquals("", fallback)
            assertTrue("Expected persisted pre-upgrade origin expansion in $legacyUrls", legacyUrls.contains(oldRawUrl))

            val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) {
                ArtGetRes(false, "", "", ByteArray(0))
            }
            try {
                val loaded = ExternalImageCache.load(
                    rawUrl = primary,
                    maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                    maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                    opaque = false,
                    legacyCacheUrls = legacyUrls,
                )
                assertNotNull("Relative watch record must recover pre-upgrade raw-origin disk bitmap", loaded)
                assertEquals(1, loaded?.width)
                assertEquals(1, loaded?.height)
                assertEquals("Disk recovery must not call engine artGet", emptyList<ArtGetReq>(), received.toList())
                assertTrue("Canonical file must be migrated on disk", ExternalImageCache.diskFileFor(primary)?.isFile == true)
            } finally {
                stop()
            }
        } finally {
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun coldStartFallbackHitDoesNotSuppressAutomaticPrimaryRetryOnBridgeAttach() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-fallback-retry-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "aabbccddeeff00112233"
        val ipcUrl = "http://peartube.ipc/v1/discover/thumb/$token"
        val ytFallbackUrl = "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"
        val server = ServerSocket(0)
        val serverThread = Thread {
            while (!server.isClosed) {
                try {
                    server.accept().use { sock ->
                        val reader = sock.getInputStream().bufferedReader()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val out = sock.getOutputStream()
                        val header = "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: ${samplePngBytes.size}\r\n\r\n"
                        out.write(header.toByteArray(Charsets.US_ASCII))
                        out.write(samplePngBytes)
                        out.flush()
                    }
                } catch (_: Exception) {
                    break
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
            ExternalImageCache.connectionFactoryForTesting = { _ ->
                URL("http://127.0.0.1:${server.localPort}/yt.png").openConnection() as HttpURLConnection
            }
            assertNull("Precondition: no active binary bridge", ActiveEngineBridge.current())

            val fallbackDelivered = CompletableDeferred<ImageBitmap>()
            val primaryUpgraded = CompletableDeferred<ImageBitmap>()
            var emissionCount = 0

            val job = launch(Dispatchers.IO) {
                TvImageCache.loadImageResolvingBridgeAttach(
                    primaryUrl = ipcUrl,
                    fallbackUrl = ytFallbackUrl,
                    maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                    maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                    opaque = false,
                ) { bmp ->
                    emissionCount++
                    if (emissionCount == 1 && bmp != null && !fallbackDelivered.isCompleted) {
                        fallbackDelivered.complete(bmp)
                    } else if (emissionCount >= 2 && bmp != null && !primaryUpgraded.isCompleted) {
                        primaryUpgraded.complete(bmp)
                    }
                }
            }

            // Cold start immediately delivers the clearnet fallback (no blank flash)...
            val firstBmp = withTimeout(5_000L) { fallbackDelivered.await() }
            assertEquals(1, firstBmp.width)

            // ...and attaching the HRPC bridge MUST still retry primaryUrl over HRPC!
            val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) { req ->
                if (req == ArtGetReq("discover-thumb", token, "")) {
                    ArtGetRes(true, "image/png", "", samplePngBytes)
                } else {
                    ArtGetRes(false, "", "", ByteArray(0))
                }
            }
            try {
                val upgradedBmp = withTimeout(5_000L) { primaryUpgraded.await() }
                job.join()
                assertEquals(1, upgradedBmp.width)
                assertEquals(listOf(ArtGetReq("discover-thumb", token, "")), received.toList())
            } finally {
                stop()
            }
        } finally {
            ExternalImageCache.connectionFactoryForTesting = null
            runCatching { server.close() }
            serverThread.join(1_000)
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun coldStartVirtualIpcLoadAutomaticallyRetriesWhenBridgeAttaches() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-bridge-retry-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "fedcba0123456789abcd"
        val ipcUrl = "http://peartube.ipc/v1/discover/thumb/$token"
        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
            assertNull("Precondition: no active binary bridge", ActiveEngineBridge.current())

            val firstMiss = CompletableDeferred<Unit>()
            val recoveredBitmap = CompletableDeferred<ImageBitmap>()
            val results = CopyOnWriteArrayList<ImageBitmap?>()

            val job = launch(Dispatchers.IO) {
                TvImageCache.loadImageResolvingBridgeAttach(
                    primaryUrl = ipcUrl,
                    maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                    maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                    opaque = false,
                ) { bmp ->
                    results += bmp
                    if (bmp == null && !firstMiss.isCompleted) {
                        firstMiss.complete(Unit)
                    } else if (bmp != null && !recoveredBitmap.isCompleted) {
                        recoveredBitmap.complete(bmp)
                    }
                }
            }

            // Wait for the cold-start miss before attaching the HRPC bridge.
            withTimeout(5_000L) { firstMiss.await() }
            assertEquals(listOf<ImageBitmap?>(null), results.toList())

            // Attach the HRPC bridge; ActiveEngineBridge.epoch must automatically drive the retry.
            val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) { req ->
                if (req == ArtGetReq("discover-thumb", token, "")) {
                    ArtGetRes(true, "image/png", "", samplePngBytes)
                } else {
                    ArtGetRes(false, "", "", ByteArray(0))
                }
            }
            try {
                val bmp = withTimeout(5_000L) { recoveredBitmap.await() }
                job.join()
                assertEquals(1, bmp.width)
                assertEquals(1, bmp.height)
                assertEquals(listOf(ArtGetReq("discover-thumb", token, "")), received.toList())
            } finally {
                stop()
            }
        } finally {
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun coldStartVirtualIpcRetryWaitsForPeerApiReadinessAfterBridgeAttach() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-peer-ready-retry-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "13579bdf02468ace1357"
        val ipcUrl = "http://peartube.ipc/v1/discover/thumb/$token"
        val peerApiReady = AtomicBoolean(false)
        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            // Cold start: peer API has not reported apiUrl yet.
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = null, failClosed = false)

            // 1. EngineBridge attaches FIRST while peer API is still starting up (apiReady == false).
            val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) { req ->
                if (peerApiReady.get() && req == ArtGetReq("discover-thumb", token, "")) {
                    ArtGetRes(true, "image/png", "", samplePngBytes)
                } else {
                    ArtGetRes(false, "", "", ByteArray(0))
                }
            }
            try {
                assertNotNull("Precondition: HRPC bridge attached first", ActiveEngineBridge.current())
                assertFalse("Precondition: peer API must not be ready yet", ActiveEngineBridge.isApiReady())

                val firstMiss = CompletableDeferred<Unit>()
                val recoveredBitmap = CompletableDeferred<ImageBitmap>()
                val job = launch(Dispatchers.IO) {
                    TvImageCache.loadImageResolvingBridgeAttach(
                        primaryUrl = ipcUrl,
                        maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                        maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                        opaque = false,
                    ) { bmp ->
                        if (bmp == null && !firstMiss.isCompleted) {
                            firstMiss.complete(Unit)
                        } else if (bmp != null && !recoveredBitmap.isCompleted) {
                            recoveredBitmap.complete(bmp)
                        }
                    }
                }

                withTimeout(5_000L) { firstMiss.await() }
                assertEquals(
                    "Initial load before peer API readiness saw empty engine reply and must not poison negative cache",
                    listOf(ArtGetReq("discover-thumb", token, "")),
                    received.toList(),
                )

                // 2. Peer API finishes starting and reports apiUrl SECOND.
                peerApiReady.set(true)
                ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)

                val bmp = withTimeout(5_000L) { recoveredBitmap.await() }
                job.join()
                assertEquals(1, bmp.width)
                assertEquals(1, bmp.height)
                assertEquals(
                    listOf(
                        ArtGetReq("discover-thumb", token, ""),
                        ArtGetReq("discover-thumb", token, ""),
                    ),
                    received.toList(),
                )
            } finally {
                stop()
            }
        } finally {
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun unjournaledLegacyEphemeralPortMissesDiskAndFallsBackCleanly() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-unjournaled-upgrade-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "2468ace013579bdf2468"
        // Older build persisted neither its ephemeral port nor loopback-origins.txt.
        val unjournaledOldUrl = "http://127.0.0.1:54321/v1/discover/thumb/$token"
        val relativeThumbPath = "/v1/discover/thumb/$token"
        val ytItem = TvRecentWatchItem(
            id = "ext:https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            kind = "external_video",
            title = "Direct Upgrade YouTube Demo",
            mediaType = "video",
            externalUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            source = "youtube",
            thumbnailUrl = relativeThumbPath,
        )
        val serverHits = AtomicInteger(0)
        val server = ServerSocket(0)
        val serverThread = Thread {
            while (!server.isClosed) {
                try {
                    server.accept().use { sock ->
                        serverHits.incrementAndGet()
                        val reader = sock.getInputStream().bufferedReader()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val out = sock.getOutputStream()
                        val header = "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: ${samplePngBytes.size}\r\n\r\n"
                        out.write(header.toByteArray(Charsets.US_ASCII))
                        out.write(samplePngBytes)
                        out.flush()
                    }
                } catch (_: Exception) {
                    break
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            // Seed a pre-upgrade disk cache file for an unjournaled ephemeral port (no loopback-origins.txt).
            File(tempDir, "${ExternalImageCache.sha256Hex(unjournaledOldUrl)}.img").writeBytes(samplePngBytes)
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
            ExternalImageCache.connectionFactoryForTesting = { _ ->
                URL("http://127.0.0.1:${server.localPort}/yt.png").openConnection() as HttpURLConnection
            }

            val legacyUrls = TvImageCache.legacyLoopbackUrlsFor(ytItem)
            assertFalse("Unjournaled ephemeral port cannot be guessed from disk hashes", legacyUrls.contains(unjournaledOldUrl))

            val (primaryNormal, fallbackNormal) = TvImageCache.resolveRecentWatchImageUrls(
                item = ytItem,
                apiUrl = "http://peartube.ipc",
                failClosed = false,
            )
            assertEquals("http://peartube.ipc$relativeThumbPath", primaryNormal)
            assertEquals("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", fallbackNormal)

            // Engine returns miss for expired token; normal mode cleanly falls back to allowlisted YouTube thumbnail.
            val (_, _, stop) = startMockHrpcBridge(supportsTitleArt = false) {
                ArtGetRes(false, "", "", ByteArray(0))
            }
            try {
                assertNull(ExternalImageCache.readDiskBytes(primaryNormal, legacyCacheUrls = legacyUrls))
                var loadedNormal: ImageBitmap? = null
                TvImageCache.loadImageResolvingBridgeAttach(
                    primaryUrl = primaryNormal,
                    fallbackUrl = fallbackNormal,
                    legacyCacheUrls = legacyUrls,
                    maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                    maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                    opaque = false,
                ) { bmp -> loadedNormal = bmp }
                assertNotNull("Unjournaled direct upgrade must cleanly fall back to YouTube thumbnail when not fail-closed", loadedNormal)
                assertEquals(1, loadedNormal?.width)
                assertEquals(1, serverHits.get())

                // In fail-closed mode, unjournaled direct upgrade misses cleanly with zero clearnet requests.
                ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)
                val (primaryPrivate, fallbackPrivate) = TvImageCache.resolveRecentWatchImageUrls(
                    item = ytItem,
                    apiUrl = "http://peartube.ipc",
                    failClosed = true,
                )
                assertEquals("", fallbackPrivate)
                var loadedPrivate: ImageBitmap? = null
                TvImageCache.loadImageResolvingBridgeAttach(
                    primaryUrl = primaryPrivate,
                    fallbackUrl = fallbackPrivate,
                    legacyCacheUrls = legacyUrls,
                    maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                    maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                    opaque = false,
                ) { bmp -> loadedPrivate = bmp }
                assertNull("Fail-closed mode must not dial clearnet fallback on unjournaled miss", loadedPrivate)
                assertEquals("Fail-closed mode must not make any clearnet HTTP requests", 1, serverHits.get())
            } finally {
                stop()
            }
        } finally {
            ExternalImageCache.connectionFactoryForTesting = null
            runCatching { server.close() }
            serverThread.join(1_000)
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun failClosedPreservesCachedP2pHashForPinnedRustEngine() = runBlocking {
        val posterHash = "b".repeat(64)
        val backdropHash = "c".repeat(64)
        val server = ServerSocket(0)
        val body = """{"id":"imdb:tt0133093","kind":"movie","title":"The Matrix","posterHash":"$posterHash","backdropHash":"$backdropHash","posterUrl":"/v1/art/$posterHash","backdropUrl":"/v1/art/$backdropHash"}"""
        val serverThread = Thread {
            while (!server.isClosed) {
                try {
                    server.accept().use { sock ->
                        val reader = sock.getInputStream().bufferedReader()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val out = sock.getOutputStream()
                        val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.toByteArray().size}\r\n\r\n$body"
                        out.write(resp.toByteArray(Charsets.UTF_8))
                        out.flush()
                    }
                } catch (_: Exception) {
                    break
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            val baseUrl = "http://127.0.0.1:${server.localPort}"
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = baseUrl, failClosed = true)
            // Populate cached P2P art hashes from local meta.card in fail-closed mode.
            val resolvedPoster = ExternalDiscoveryApi.resolveImdbPosterUrl("tt0133093")
            assertEquals("$baseUrl/v1/poster/tt0133093?hash=$posterHash", resolvedPoster)

            // TV resolvers must preserve the cached ?hash=<64hex> in fail-closed mode when rawUrl is blank
            // so pinned Rust (which only handles p2p hash artGet) can still serve locally held P2P artwork.
            assertEquals(
                "http://peartube.ipc/v1/poster/tt0133093?hash=$posterHash",
                TvImageCache.resolvePosterUrl(null, "tt0133093", "http://peartube.ipc", failClosed = true),
            )
            assertEquals(
                "http://peartube.ipc/v1/backdrop/tt0133093?hash=$backdropHash",
                TvImageCache.resolveBackdropUrl(null, "tt0133093", "http://peartube.ipc", failClosed = true),
            )
        } finally {
            runCatching { server.close() }
            serverThread.join(1_000)
        }
    }

    @Test
    fun loopbackRebaseHandlesVirtualIpcOriginInBothDirections() {
        val token = "0123456789abcdef0123"
        assertEquals(
            "http://peartube.ipc/v1/discover/thumb/$token",
            TvImageCache.resolveLoopbackImageUrl(
                rawUrl = "http://127.0.0.1:41234/v1/discover/thumb/$token",
                apiUrl = "http://peartube.ipc",
            ),
        )
        assertEquals(
            "http://127.0.0.1:52999/v1/discover/thumb/$token",
            TvImageCache.resolveLoopbackImageUrl(
                rawUrl = "http://peartube.ipc/v1/discover/thumb/$token",
                apiUrl = "http://127.0.0.1:52999",
            ),
        )
    }

    @Test
    fun youtubeExternalVideoProvidesAllowlistedFallbackWhenNotFailClosedAndBlocksWhenFailClosed() {
        val token = "0123456789abcdef0123"
        val ytItem = TvRecentWatchItem(
            id = "ext:https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            kind = "external_video",
            title = "Demo Video",
            mediaType = "video",
            externalUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42",
            source = "youtube",
            thumbnailUrl = "http://127.0.0.1:41234/v1/discover/thumb/$token",
        )

        val (primary, fallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = ytItem,
            apiUrl = "http://peartube.ipc",
            failClosed = false,
        )
        assertEquals("http://peartube.ipc/v1/discover/thumb/$token", primary)
        assertEquals("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", fallback)
        assertTrue(ExternalImageCache.isAllowedUrl(fallback))

        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            TvImageCache.youtubeThumbnailFallbackUrl("https://youtu.be/dQw4w9WgXcQ?si=abc"),
        )
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            TvImageCache.youtubeThumbnailFallbackUrl("https://www.youtube.com/shorts/dQw4w9WgXcQ"),
        )
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            TvImageCache.youtubeThumbnailFallbackUrl("https://www.youtube.com/live/dQw4w9WgXcQ"),
        )
        assertEquals("", TvImageCache.youtubeThumbnailFallbackUrl("https://rumble.com/v12345-example.html"))

        val (fcPrimary, fcFallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = ytItem,
            apiUrl = "http://peartube.ipc",
            failClosed = true,
        )
        assertEquals("http://peartube.ipc/v1/discover/thumb/$token", fcPrimary)
        assertEquals("", fcFallback)

        val clearnetThumbItem = ytItem.copy(thumbnailUrl = "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg")
        assertEquals(
            "" to "",
            TvImageCache.resolveRecentWatchImageUrls(
                item = clearnetThumbItem,
                apiUrl = "http://peartube.ipc",
                failClosed = true,
            ),
        )
    }

    @Test
    fun catalogRecentWatchResolvesBackdropWithPosterFallbackAndConvertsLegacyArtHashUrls() {
        val hash = "a".repeat(64)
        val ipc = "http://peartube.ipc"
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = ipc, failClosed = false)

        val catalogItem = TvRecentWatchItem(
            id = "cat:tt0133093",
            kind = "catalog",
            title = "The Matrix",
            imdbId = "tt0133093",
            mediaType = "movie",
        )
        val (primary, fallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = catalogItem,
            apiUrl = ipc,
            failClosed = false,
        )
        assertEquals("https://images.metahub.space/background/large/tt0133093/img", primary)
        assertEquals("$ipc/v1/poster/tt0133093", fallback)

        val legacyHashItem = catalogItem.copy(
            backdropUrl = "http://127.0.0.1:41234/v1/art/$hash",
        )
        val (hashPrimary, hashFallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = legacyHashItem,
            apiUrl = ipc,
            failClosed = false,
        )
        assertEquals("$ipc/v1/backdrop/tt0133093?hash=$hash", hashPrimary)
        assertEquals("$ipc/v1/poster/tt0133093", hashFallback)

        val legacyThumbItem = catalogItem.copy(
            thumbnailUrl = "http://127.0.0.1:41234/v1/art/$hash",
        )
        val (thumbPrimary, thumbFallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = legacyThumbItem,
            apiUrl = ipc,
            failClosed = false,
        )
        assertEquals("$ipc/v1/backdrop/tt0133093?hash=$hash", thumbPrimary)
        assertEquals("https://images.metahub.space/background/large/tt0133093/img", thumbFallback)

        val (heroBackdrop, heroFallback) = TvImageCache.resolveRecentWatchBackdropUrls(
            item = catalogItem,
            apiUrl = ipc,
            failClosed = false,
        )
        assertEquals("https://images.metahub.space/background/large/tt0133093/img", heroBackdrop)
        assertEquals("$ipc/v1/poster/tt0133093", heroFallback)
    }
}
