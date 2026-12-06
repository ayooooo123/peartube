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
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList

class ExternalImageCacheLoopbackTest {

    @After
    fun tearDown() {
        ExternalDiscoveryApi.clearnetRequestHook = null
        ExternalImageCache.diskReadHook = null
        ExternalImageCache.clearNegativeCache()
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = null, failClosed = false)
    }

    @Test
    fun loopbackDiskCacheKeyCollapsesEphemeralPortAndVirtualIpcOrigins() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-loopback-disk-test").toFile()
        val prevDir = ExternalImageCache.diskDirectory()
        val token = "0123456789abcdef0123"
        val oldPortUrl = "http://127.0.0.1:41234/v1/discover/thumb/$token"
        val newPortUrl = "http://127.0.0.1:52999/v1/discover/thumb/$token"
        val ipcUrl = "http://peartube.ipc/v1/discover/thumb/$token"
        try {
            ExternalImageCache.setDiskDirectoryForTesting(tempDir)
            // Seed a non-empty file under the canonical key written for oldPortUrl via a real loopback fetch,
            // or directly verify that all three origins resolve to the same disk cache file.
            val canonicalOld = ExternalImageCache.diskFileFor(oldPortUrl)
            val canonicalNew = ExternalImageCache.diskFileFor(newPortUrl)
            val canonicalIpc = ExternalImageCache.diskFileFor(ipcUrl)
            assertNotNull(canonicalOld)
            assertEquals(canonicalOld, canonicalNew)
            assertEquals(canonicalOld, canonicalIpc)

            // Distinct paths must still map to distinct disk cache files.
            val otherUrl = "http://peartube.ipc/v1/discover/thumb/fedcba98765432109876"
            assert(canonicalIpc != ExternalImageCache.diskFileFor(otherUrl))
        } finally {
            ExternalImageCache.setDiskDirectoryForTesting(prevDir)
            tempDir.deleteRecursively()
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

        // Without an active HRPC bridge, http://peartube.ipc/v1/poster/<tt> must fall back to clearnet
        // instead of attempting a doomed DNS lookup on the virtual host peartube.ipc.
        assertNull(ExternalImageCache.loadBitmap("http://peartube.ipc/v1/poster/tt0133093"))
        assertEquals(
            listOf("https://images.metahub.space/poster/medium/tt0133093/img"),
            clearnetCalls.toList(),
        )

        // In fail-closed mode, clearnet must remain blocked and no clearnet request may fire.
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
        assertNull("Precondition: no active binary bridge", ActiveEngineBridge.current())

        // Cold-start miss before EngineBridge attaches must not write a 10-minute negative cache entry.
        assertNull(ExternalImageCache.loadBitmap(url))

        val received = CopyOnWriteArrayList<ArtGetReq>()
        val stopSignal = CompletableDeferred<Unit>()
        lateinit var deliverToClient: (ByteArray) -> Unit
        val transport = object : EngineTransport {
            override val supportsBinaryRpc: Boolean = true
            override suspend fun sendBytes(data: ByteArray) {
                val dec = CompactDecoder(data, 4, data.size)
                if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                val id = dec.uint()
                val cmd = dec.uint()
                dec.uint()
                val body = dec.buffer()
                if (cmd != PearTubeIpcCommands.ART_GET) return
                received += ArtGetReq.decode(body)
                val enc = CompactEncoder(64)
                enc.uint(BareRpcWire.TYPE_RESPONSE)
                enc.uint(id)
                enc.bool(false)
                enc.uint(0L)
                enc.buffer(ArtGetRes(false, "", "", ByteArray(0)).encode())
                deliverToClient(BareRpcWire.frame(enc.toByteArray()))
            }

            override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                deliverToClient = onBytes
                stopSignal.await()
            }
        }
        val bridge = EngineBridge(transport = transport, onEvent = { _, _ -> })
        val reader = launch(Dispatchers.IO) { bridge.read() }
        ActiveEngineBridge.set(bridge)
        try {
            ExternalImageCache.loadBitmap(url)
        } finally {
            ActiveEngineBridge.clearIf(bridge)
            stopSignal.complete(Unit)
            reader.join()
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
    }
}
