package com.peartube.app

import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.ArtGetReq
import com.peartube.shared.ArtGetRes
import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.PearTubeIpcCommands
import com.peartube.shared.isP2PMediaTarget
import com.peartube.shared.parseIpcArtUrl
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.URL
import java.nio.file.Files
import java.util.Base64
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ExternalImageCacheLoopbackTest {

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
    fun legacyRawDiskCacheIsRecoveredAndMigratedAcrossPortAndIpcRebase() {
        val tempDir = Files.createTempDirectory("pt-loopback-disk-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "0123456789abcdef0123"
        val oldPortUrl = "http://127.0.0.1:41234/v1/discover/thumb/$token"
        val newPortUrl = "http://127.0.0.1:52999/v1/discover/thumb/$token"
        val ipcUrl = "http://peartube.ipc/v1/discover/thumb/$token"
        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            val canonicalOld = ExternalImageCache.diskFileFor(oldPortUrl)
            val canonicalNew = ExternalImageCache.diskFileFor(newPortUrl)
            val canonicalIpc = ExternalImageCache.diskFileFor(ipcUrl)
            assertNotNull(canonicalOld)
            assertEquals(canonicalOld, canonicalNew)
            assertEquals(canonicalOld, canonicalIpc)

            // Seed a pre-upgrade disk cache file written under the old raw loopback URL hash.
            val legacyFile = File(tempDir, "${ExternalImageCache.sha256Hex(oldPortUrl)}.img")
            legacyFile.writeBytes(samplePngBytes)
            assertFalse("Canonical file must not exist before recovery", canonicalIpc?.exists() == true)

            // Rebased IPC lookup with legacy candidate recovers bytes and migrates them to canonical file.
            val recovered = ExternalImageCache.readDiskBytes(ipcUrl, legacyCacheUrls = listOf(oldPortUrl))
            assertNotNull(recovered)
            assertArrayEquals(samplePngBytes, recovered)
            assertTrue("Canonical file must be migrated on disk", canonicalIpc?.isFile == true)
            assertArrayEquals(samplePngBytes, canonicalIpc?.readBytes())

            // Legacy /v1/art/<64hex> file also recovers when upgraded to /v1/backdrop/<tt>?hash=<64hex>.
            val artHash = "a".repeat(64)
            val legacyArtUrl = "http://127.0.0.1:41234/v1/art/$artHash"
            val upgradedTitleUrl = "http://peartube.ipc/v1/backdrop/tt0133093?hash=$artHash"
            File(tempDir, "${ExternalImageCache.sha256Hex(legacyArtUrl)}.img").writeBytes(samplePngBytes)
            val recoveredArt = ExternalImageCache.readDiskBytes(upgradedTitleUrl, legacyCacheUrls = listOf(legacyArtUrl))
            assertArrayEquals(samplePngBytes, recoveredArt)

            // An unrelated legacy URL must never satisfy a different target path.
            val otherUrl = "http://peartube.ipc/v1/discover/thumb/fedcba98765432109876"
            assertNull(ExternalImageCache.readDiskBytes(otherUrl, legacyCacheUrls = listOf(oldPortUrl)))
        } finally {
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun concurrentWritesFromAliasedOriginsUseUniqueTempFilesWithoutCorruption() {
        val tempDir = Files.createTempDirectory("pt-atomic-write-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "abcdef0123456789abcd"
        val aliases = listOf(
            "http://127.0.0.1:41001/v1/discover/thumb/$token",
            "http://127.0.0.1:41002/v1/discover/thumb/$token",
            "http://127.0.0.1:41003/v1/discover/thumb/$token",
            "http://localhost:42001/v1/discover/thumb/$token",
            "http://localhost:42002/v1/discover/thumb/$token",
            "http://peartube.ipc/v1/discover/thumb/$token",
            "http://127.0.0.1:41004/v1/discover/thumb/$token",
            "http://127.0.0.1:41005/v1/discover/thumb/$token",
        )
        val payloads = aliases.indices.map { idx -> ByteArray(16_384) { ((idx + 1) * 17).toByte() } }
        val pool = Executors.newFixedThreadPool(aliases.size)
        val ready = CountDownLatch(aliases.size)
        val go = CountDownLatch(1)
        val done = CountDownLatch(aliases.size)
        val errors = CopyOnWriteArrayList<Throwable>()
        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            for (i in aliases.indices) {
                val url = aliases[i]
                val payload = payloads[i]
                pool.execute {
                    ready.countDown()
                    go.await(5, TimeUnit.SECONDS)
                    try {
                        repeat(10) {
                            ExternalImageCache.writeDiskAtomic(ExternalImageCache.diskFileFor(url), payload)
                        }
                    } catch (e: Exception) {
                        errors += e
                    } finally {
                        done.countDown()
                    }
                }
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS))
            go.countDown()
            assertTrue(done.await(15, TimeUnit.SECONDS))
            assertTrue("Concurrent atomic writes failed: $errors", errors.isEmpty())

            val target = ExternalImageCache.diskFileFor(aliases.first())
            assertNotNull(target)
            val finalBytes = target?.readBytes() ?: ByteArray(0)
            assertTrue(
                "Final bytes must match one complete payload without tearing (len=${finalBytes.size})",
                payloads.any { it.contentEquals(finalBytes) },
            )
            val leftovers = tempDir.listFiles { f -> f.name.endsWith(".tmp") }.orEmpty()
            assertEquals("No leftover .tmp files allowed", 0, leftovers.size)
        } finally {
            pool.shutdownNow()
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun failClosedToggleMidFetchDisconnectsActiveClearnetHttpAndDiscardsBytes() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-midfetch-abort-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val server = ServerSocket(0)
        val requestStarted = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)
        val serverThread = Thread {
            try {
                server.accept().use { sock ->
                    val reader = sock.getInputStream().bufferedReader()
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val out = sock.getOutputStream()
                    val header = "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 4096\r\n\r\n"
                    out.write(header.toByteArray(Charsets.US_ASCII))
                    out.write(samplePngBytes)
                    out.flush()
                    requestStarted.countDown()
                    // Hold the remaining body bytes open until the test finishes or client disconnects.
                    releaseServer.await(10, TimeUnit.SECONDS)
                }
            } catch (_: Exception) {
                requestStarted.countDown()
            }
        }.apply { isDaemon = true; start() }

        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
            ExternalImageCache.connectionFactoryForTesting = { _ ->
                URL("http://127.0.0.1:${server.localPort}/poster.png").openConnection() as HttpURLConnection
            }

            val clearnetUrl = "https://images.metahub.space/poster/medium/tt0133093/img"
            val loadDeferred = async(Dispatchers.IO) { ExternalImageCache.loadBitmap(clearnetUrl) }
            assertTrue("Server must receive request before toggle", requestStarted.await(5, TimeUnit.SECONDS))

            val startAbortNs = System.nanoTime()
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)
            val result = loadDeferred.await()
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startAbortNs)

            assertNull("Mid-fetch fail-closed toggle must discard in-flight clearnet response", result)
            assertTrue("Expected immediate disconnect instead of 8s readTimeout (elapsed=${elapsedMs}ms)", elapsedMs < 3_000L)
            assertEquals("No bytes may be written to disk after fail-closed abort", 0, tempDir.listFiles().orEmpty().size)
        } finally {
            releaseServer.countDown()
            runCatching { server.close() }
            serverThread.join(2_000)
            ExternalImageCache.connectionFactoryForTesting = null
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun failClosedBlocksLiveUncachedDiscoverThumbOverHrpcAndLoopbackHttp() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-failclosed-discover-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "0123456789abcdef0123"
        val httpHits = AtomicInteger(0)
        val server = ServerSocket(0)
        val acceptThread = Thread {
            while (!server.isClosed) {
                try {
                    server.accept().use { sock ->
                        httpHits.incrementAndGet()
                        val out = sock.getOutputStream()
                        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".toByteArray(Charsets.US_ASCII))
                        out.flush()
                    }
                } catch (_: Exception) {
                    break
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)

            // 1. Over binary HRPC: uncached /v1/discover/thumb/<token> must NOT issue live ART_GET in fail-closed mode.
            val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) {
                ArtGetRes(true, "image/png", "", samplePngBytes)
            }
            try {
                assertNull(ExternalImageCache.loadBitmap("http://peartube.ipc/v1/discover/thumb/$token"))
                assertEquals("Fail-closed must not call engine artGet for uncached discover-thumb", emptyList<ArtGetReq>(), received.toList())
            } finally {
                stop()
            }

            // 2. Over loopback HTTP: uncached /v1/discover/thumb/<token> must NOT hit local HTTP proxy either.
            val base = "http://127.0.0.1:${server.localPort}"
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = base, failClosed = true)
            assertNull(ExternalImageCache.loadBitmap("$base/v1/discover/thumb/$token"))
            assertEquals("Fail-closed must not hit loopback HTTP for uncached discover-thumb", 0, httpHits.get())

            // 3. Already-cached local disk entry for the same token remains readable in fail-closed mode.
            ExternalImageCache.writeDiskAtomic(ExternalImageCache.diskFileFor("$base/v1/discover/thumb/$token"), samplePngBytes)
            assertArrayEquals(samplePngBytes, ExternalImageCache.readDiskBytes("http://peartube.ipc/v1/discover/thumb/$token"))
        } finally {
            runCatching { server.close() }
            acceptThread.join(1_000)
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun hashlessTitleArtOnPinnedRustInPrivateModeFailsClosedWhileKnownP2pHashStillQueriesP2p() = runBlocking {
        val clearnetCalls = Collections.synchronizedList(mutableListOf<String>())
        val hash = "7".repeat(64)
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)
        ExternalDiscoveryApi.clearnetRequestHook = { url ->
            clearnetCalls.add(url)
            throw java.io.IOException("test: fail-closed must never dial clearnet")
        }

        val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) { req ->
            if (req.kind == "p2p" && req.id == hash) {
                ArtGetRes(true, "image/png", "\"$hash\"", samplePngBytes)
            } else {
                ArtGetRes(false, "", "", ByteArray(0))
            }
        }
        try {
            // Hashless /v1/poster/<tt> on pinned Rust in private mode fails cleanly with zero clearnet traffic.
            assertNull(ExternalImageCache.loadBitmap("http://peartube.ipc/v1/poster/tt0133093"))
            assertEquals(emptyList<String>(), clearnetCalls.toList())

            // With ?hash=<64hex>, pinned Rust receives ArtGetReq("p2p", hash, "") and still never dials clearnet.
            received.clear()
            ExternalImageCache.clearNegativeCache()
            ExternalImageCache.loadBitmap("http://peartube.ipc/v1/poster/tt0133093?hash=$hash")
            assertEquals(listOf(ArtGetReq("p2p", hash, "")), received.toList())
            assertEquals(emptyList<String>(), clearnetCalls.toList())
        } finally {
            stop()
        }
    }

    @Test
    fun virtualIpcTitleArtFallsBackToClearnetWhenBridgeIsNotAttached() = runBlocking {
        val clearnetCalls = Collections.synchronizedList(mutableListOf<String>())
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
        ExternalDiscoveryApi.clearnetRequestHook = { url ->
            clearnetCalls.add(url)
            throw java.io.IOException("test: stop before live network")
        }
        assertNull("Precondition: no active binary bridge", ActiveEngineBridge.current())

        assertNull(ExternalImageCache.loadBitmap("http://peartube.ipc/v1/poster/tt0133093"))
        assertEquals(
            listOf("https://images.metahub.space/poster/medium/tt0133093/img"),
            clearnetCalls.toList(),
        )

        clearnetCalls.clear()
        ExternalImageCache.clearNegativeCache()
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)
        assertNull(ExternalImageCache.loadBitmap("http://peartube.ipc/v1/poster/tt0133093"))
        assertEquals(emptyList<String>(), clearnetCalls.toList())
    }

    @Test
    fun virtualIpcDiscoverThumbBeforeBridgeAttachDoesNotPoisonNegativeCache() = runBlocking {
        val token = "0123456789abcdef0123"
        val url = "http://peartube.ipc/v1/discover/thumb/$token"
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
        assertNull("Precondition: no active binary bridge", ActiveEngineBridge.current())

        assertNull(ExternalImageCache.loadBitmap(url))

        val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) {
            ArtGetRes(false, "", "", ByteArray(0))
        }
        try {
            ExternalImageCache.loadBitmap(url)
        } finally {
            stop()
        }
        assertEquals(listOf(ArtGetReq("discover-thumb", token, "")), received.toList())
    }

    @Test
    fun resolveLoopbackThumbUrlAcceptsVirtualIpcOriginAndExtractImdbIdHandlesEpisodeSuffixAndCase() {
        assertEquals(
            "http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123",
            resolveLoopbackThumbUrl(
                "http://peartube.ipc",
                "http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123",
            ),
        )
        assertEquals(
            "http://127.0.0.1:52999/v1/discover/thumb/0123456789abcdef0123",
            resolveLoopbackThumbUrl(
                "http://127.0.0.1:52999",
                "http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123",
            ),
        )
        assertEquals("tt0133093", extractImdbId("tt0133093:1:2"))
        assertEquals("tt0133093", extractImdbId("TT0133093"))
        assertNull(extractImdbId("tt0133093/../../evil"))

        // Bracketed IPv6 loopback URLs must be classified identically to 127.0.0.1 / localhost.
        val ipv6Thumb = "http://[::1]:8174/v1/discover/thumb/0123456789abcdef0123"
        assertEquals(ArtGetReq("discover-thumb", "0123456789abcdef0123", ""), parseIpcArtUrl(ipv6Thumb))
        assertTrue(isP2PMediaTarget("imdb:tt0133093", "http://[::1]:49343/?key=aaa"))
        assertEquals(ipv6Thumb, resolveLoopbackThumbUrl("http://[::1]:8174", ipv6Thumb))
        assertTrue(ExternalImageCache.isClearnetProxiedLocalArt(ipv6Thumb))
    }

    @Test
    fun inFlightEngineProxyDiscoverThumbIsDiscardedAndNotCachedWhenFailClosedTogglesOn() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-inflight-proxy-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "11223344556677889900"
        val ipcUrl = "http://peartube.ipc/v1/discover/thumb/$token"
        val started = CountDownLatch(1)
        val allowReply = CountDownLatch(1)
        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
            val (_, _, stop) = startMockHrpcBridge(supportsTitleArt = false) {
                started.countDown()
                allowReply.await(5, TimeUnit.SECONDS)
                ArtGetRes(true, "image/png", "", samplePngBytes)
            }
            try {
                val deferred = async(Dispatchers.IO) { ExternalImageCache.loadBitmap(ipcUrl) }
                assertTrue("Engine artGet must be in flight before toggle", started.await(5, TimeUnit.SECONDS))
                val startCancelNs = System.nanoTime()
                ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)
                // Must cancel immediately while the engine reply is still blocked (before allowReply.countDown()).
                val res = withTimeout(2_000L) { deferred.await() }
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startCancelNs)
                assertNull("In-flight proxied discover-thumb must be canceled after fail-closed toggles on", res)
                assertTrue("Expected immediate mid-flight cancellation instead of waiting for engine reply (elapsed=${elapsedMs}ms)", elapsedMs < 1_500L)
                assertFalse(
                    "In-flight proxied discover-thumb bytes must not be written to disk after fail-closed toggles on",
                    ExternalImageCache.diskFileFor(ipcUrl)?.exists() == true,
                )
            } finally {
                allowReply.countDown()
                stop()
            }
        } finally {
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun coldStartFallbackFailureDoesNotPoisonNegativeCacheForVirtualIpcUrl() = runBlocking {
        val hash = "8".repeat(64)
        val url = "http://peartube.ipc/v1/poster/tt0133093?hash=$hash"
        val server = ServerSocket(0)
        val acceptThread = Thread {
            while (!server.isClosed) {
                try {
                    server.accept().use { sock ->
                        val reader = sock.getInputStream().bufferedReader()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val out = sock.getOutputStream()
                        out.write("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n".toByteArray(Charsets.US_ASCII))
                        out.flush()
                    }
                } catch (_: Exception) {
                    break
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
            ExternalImageCache.connectionFactoryForTesting = { _ ->
                URL("http://127.0.0.1:${server.localPort}/fail").openConnection() as HttpURLConnection
            }
            assertNull("Precondition: no active binary bridge", ActiveEngineBridge.current())

            // Cold-start fallback returns 500 while bridge is not attached; must NOT poison failedUrls[url].
            assertNull(ExternalImageCache.loadBitmap(url))

            // Without clearing negative cache, attaching the bridge must immediately query P2P artGet.
            val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) {
                ArtGetRes(false, "", "", ByteArray(0))
            }
            try {
                ExternalImageCache.loadBitmap(url)
                assertEquals(listOf(ArtGetReq("p2p", hash, "")), received.toList())
            } finally {
                stop()
            }
        } finally {
            ExternalImageCache.connectionFactoryForTesting = null
            runCatching { server.close() }
            acceptThread.join(1_000)
        }
    }

    @Test
    fun configureLocalMetaPreservesP2pArtHashesAcrossOriginAndPrivacyTransitions() = runBlocking {
        val posterHash = "d".repeat(64)
        val backdropHash = "e".repeat(64)
        val body = """{"id":"imdb:tt0133093","kind":"movie","title":"The Matrix","posterHash":"$posterHash","backdropHash":"$backdropHash","posterUrl":"/v1/art/$posterHash","backdropUrl":"/v1/art/$backdropHash"}"""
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
            val oldOrigin = "http://127.0.0.1:${server.localPort}"
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = oldOrigin, failClosed = false)
            assertEquals("$oldOrigin/v1/poster/tt0133093?hash=$posterHash", ExternalDiscoveryApi.resolveImdbPosterUrl("tt0133093"))

            // Transition origin AND turn on fail-closed privacy: P2P ?hash= entries must survive rebased.
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)
            assertEquals(
                "http://peartube.ipc/v1/poster/tt0133093?hash=$posterHash",
                ExternalDiscoveryApi.cachedImdbPosterUrl("tt0133093"),
            )
            assertEquals(
                "http://peartube.ipc/v1/backdrop/tt0133093?hash=$backdropHash",
                ExternalDiscoveryApi.cachedImdbBackdropUrl("tt0133093"),
            )

            // Even a hashless /v1/poster/<tt> load on pinned Rust in private mode recovers the preserved hash.
            val clearnetCalls = Collections.synchronizedList(mutableListOf<String>())
            ExternalDiscoveryApi.clearnetRequestHook = { clearnetCalls.add(it) }
            val (_, received, stop) = startMockHrpcBridge(supportsTitleArt = false) { req ->
                if (req == ArtGetReq("p2p", posterHash, "")) {
                    ArtGetRes(true, "image/png", "\"$posterHash\"", samplePngBytes)
                } else {
                    ArtGetRes(false, "", "", ByteArray(0))
                }
            }
            try {
                ExternalImageCache.loadBitmap("http://peartube.ipc/v1/poster/tt0133093")
                assertEquals(listOf(ArtGetReq("p2p", posterHash, "")), received.toList())
                assertEquals(emptyList<String>(), clearnetCalls.toList())
            } finally {
                stop()
            }
        } finally {
            runCatching { server.close() }
            serverThread.join(1_000)
        }
    }

    @Test
    fun configureLocalMetaPreservesP2pArtHashesThroughNullApiOrigin() = runBlocking {
        val posterHash = "1".repeat(64)
        val backdropHash = "2".repeat(64)
        val body = """{"id":"imdb:tt0133093","kind":"movie","title":"The Matrix","posterHash":"$posterHash","backdropHash":"$backdropHash","posterUrl":"/v1/art/$posterHash","backdropUrl":"/v1/art/$backdropHash"}"""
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
            val originA = "http://127.0.0.1:${server.localPort}"
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = originA, failClosed = false)
            assertEquals("$originA/v1/poster/tt0133093?hash=$posterHash", ExternalDiscoveryApi.resolveImdbPosterUrl("tt0133093"))

            // Engine stops/restarts and clears apiUrl to null before reporting originB.
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = null, failClosed = true)
            assertNull("Relative P2P path must not leak while apiUrl is null and no bridge is attached", ExternalDiscoveryApi.cachedImdbPosterUrl("tt0133093"))

            // When originB arrives, verified 64-hex P2P hashes must survive rebased onto originB.
            val originB = "http://peartube.ipc"
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = originB, failClosed = true)
            assertEquals("$originB/v1/poster/tt0133093?hash=$posterHash", ExternalDiscoveryApi.cachedImdbPosterUrl("tt0133093"))
            assertEquals("$originB/v1/backdrop/tt0133093?hash=$backdropHash", ExternalDiscoveryApi.cachedImdbBackdropUrl("tt0133093"))
        } finally {
            runCatching { server.close() }
            serverThread.join(1_000)
        }
    }

    @Test
    fun failClosedRaceRightBeforeConnectPreventsClearnetSocketConnect() = runBlocking {
        val accepts = AtomicInteger(0)
        val server = ServerSocket(0)
        val acceptThread = Thread {
            while (!server.isClosed) {
                try {
                    server.accept().use { sock ->
                        accepts.incrementAndGet()
                        val out = sock.getOutputStream()
                        out.write("HTTP/1.1 200 OK\r\nContent-Length: ${samplePngBytes.size}\r\n\r\n".toByteArray(Charsets.US_ASCII))
                        out.write(samplePngBytes)
                        out.flush()
                    }
                } catch (_: Exception) {
                    break
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = false)
            ExternalImageCache.connectionFactoryForTesting = { _ ->
                URL("http://127.0.0.1:${server.localPort}/race.png").openConnection() as HttpURLConnection
            }
            // Toggle fail-closed on after registration and immediately before opened.connect().
            ExternalDiscoveryApi.clearnetRequestHook = { _ ->
                ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)
            }
            val result = ExternalImageCache.loadBitmap("https://images.metahub.space/poster/medium/tt0133093/img")
            assertNull("Clearnet fetch must abort when fail-closed turns on right before connect", result)
            assertEquals("Zero TCP connections may reach clearnet once fail-closed activates before connect", 0, accepts.get())
        } finally {
            ExternalImageCache.connectionFactoryForTesting = null
            runCatching { server.close() }
            acceptThread.join(1_000)
        }
    }

    @Test
    fun disablingP2pOnlyMetadataClearsFailClosedImmediatelyWithoutStaleSettingsRead() {
        val settingsFlow = MutableStateFlow(Settings(p2pOnlyMetadata = true, privateRouting = false))
        val metaSourcesFlow = MutableStateFlow(MetaSourcesState(p2pOnlyMetadata = true))
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = "http://peartube.ipc", failClosed = true)
        assertTrue("Precondition: fail-closed must start enabled", ExternalDiscoveryApi.isFailClosed())

        val changed = applyAndConfigureMetaSourcesState(
            settingsFlow = settingsFlow,
            metaSourcesFlow = metaSourcesFlow,
            apiUrl = "http://peartube.ipc",
            updated = MetaSourcesState(p2pOnlyMetadata = false),
        )

        assertNotNull("Expected settings update for disk persistence", changed)
        assertFalse("Settings.p2pOnlyMetadata must update before configureLocalMeta", settingsFlow.value.p2pOnlyMetadata)
        assertFalse("MetaSourcesState.p2pOnlyMetadata must update", metaSourcesFlow.value.p2pOnlyMetadata)
        assertFalse("Disabling P2P-only metadata must immediately clear fail-closed policy", ExternalDiscoveryApi.isFailClosed())

        // If Private Routing is enabled, disabling P2P-only metadata must keep fail-closed active.
        val privateSettingsFlow = MutableStateFlow(Settings(p2pOnlyMetadata = true, privateRouting = true))
        val privateMetaFlow = MutableStateFlow(MetaSourcesState(p2pOnlyMetadata = true))
        applyAndConfigureMetaSourcesState(
            settingsFlow = privateSettingsFlow,
            metaSourcesFlow = privateMetaFlow,
            apiUrl = "http://peartube.ipc",
            updated = MetaSourcesState(p2pOnlyMetadata = false),
        )
        assertFalse(privateSettingsFlow.value.p2pOnlyMetadata)
        assertTrue("Private routing must keep fail-closed enabled when P2P-only is toggled off", ExternalDiscoveryApi.isFailClosed())
    }
}
