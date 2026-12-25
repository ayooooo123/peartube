package com.peartube.shared

import com.peartube.app.LoopbackApi
import com.peartube.app.LoopbackApiException
import com.peartube.app.TrackItem
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URL

class VirtualIpcGuardTest {
    private val notAvailable = "This isn't available in this version of PearTube."

    /** Runs [block] with an attached binary bridge whose engine answers every control call with [error]. */
    private fun withEngineError(error: String, block: suspend () -> Unit) = runBlocking {
        val stop = CompletableDeferred<Unit>()
        val client = CompletableDeferred<(ByteArray) -> Unit>()
        val bridge = EngineBridge(
            transport = object : EngineTransport {
                override val supportsBinaryRpc: Boolean = true

                override suspend fun sendBytes(data: ByteArray) {
                    val dec = CompactDecoder(data, 4, data.size)
                    if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                    val enc = CompactEncoder(64)
                    enc.uint(BareRpcWire.TYPE_RESPONSE)
                    enc.uint(dec.uint())
                    enc.bool(true)
                    enc.uint(0L)
                    enc.utf8(error)
                    enc.utf8("")
                    enc.int(0L)
                    client.await()(BareRpcWire.frame(enc.toByteArray()))
                }

                override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                    client.complete(onBytes)
                    stop.await()
                }
            },
            onEvent = { _, _ -> },
        )
        ActiveEngineBridge.set(bridge)
        val reader = launch(Dispatchers.IO) { bridge.read() }
        try {
            block()
        } finally {
            stop.complete(Unit)
            reader.join()
            ActiveEngineBridge.clearIf(bridge)
        }
    }

    private fun failureText(result: Result<*>): String {
        val error = result.exceptionOrNull()
        assertTrue("Expected a LoopbackApiException, got $error", error is LoopbackApiException)
        return error!!.message.orEmpty()
    }

    @Test
    fun onlyTheExactHostIsVirtual() {
        listOf(
            "http://peartube.ipc",
            "http://PearTube.IPC/v1/blob?key=a b",
            "http://peartube.ipc:8174/v1/settings",
            "https://peartube.ipc/",
        ).forEach { assertTrue(it, isVirtualIpcUrl(it)) }
        listOf(
            "http://peartube.ipc.example.com/",
            "http://notpeartube.ipc/",
            "http://example.com/peartube.ipc",
            "http://127.0.0.1:8174/v1/settings",
            "/v1/settings",
            "",
        ).forEach { assertFalse(it, isVirtualIpcUrl(it)) }
    }

    @Test
    fun openingAVirtualUrlThrowsAPlainMessage() {
        val error = assertThrows(VirtualIpcUrlException::class.java) {
            openNetworkConnection(URL("http://PearTube.ipc:80/v1/blob?key=sample"))
        }
        assertFalse(error.message.orEmpty().contains("peartube.ipc", ignoreCase = true))
        assertEquals("example.com", openNetworkConnection(URL("http://example.com/a")).url.host)
    }

    @Test
    fun thePlayerAndSharedLinksNeverGetAVirtualUrl() {
        assertThrows(VirtualIpcUrlException::class.java) { requireNetworkUrl("http://peartube.ipc/v1/blob?key=sample") }
        assertEquals("http://127.0.0.1:9/a", requireNetworkUrl("http://127.0.0.1:9/a"))
        assertEquals(null, TrackItem.remoteHttpUrlOrNull("http://peartube.ipc/v1/blob?key=sample"))
        assertEquals("http://example.com/a", TrackItem.remoteHttpUrlOrNull("http://example.com/a"))
    }

    @Test
    fun entryInfoRouteKeepsTheDecodedKeyAndReadFlag() {
        val (command, params) = mapLoopbackRouteToHrpc("GET", "/v1/entries/info?key=album%3Aone%2Ftwo%20b&read=1")!!
        assertEquals("entries.info", command)
        assertEquals("album:one/two b", params.getString("key"))
        assertEquals("1", params.getString("read"))
    }

    @Test
    fun unmappedRouteFailsPlainlyWithoutAnHttpConnection() = withEngineError("not used") {
        ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { server ->
            for (base in listOf("http://127.0.0.1:${server.localPort}", "http://peartube.ipc")) {
                val text = failureText(
                    LoopbackApi { base }.requestJson("GET", "/v1/no-such-route?key=sample", readTimeoutMs = 300),
                )
                assertEquals(notAvailable, text)
                listOf("no-such-route", "peartube.ipc", "Cleartext").forEach {
                    assertFalse(text, text.contains(it, ignoreCase = true))
                }
            }
            server.soTimeout = 200
            assertThrows(SocketTimeoutException::class.java) { server.accept() }
        }
    }

    @Test
    fun anEngineWithoutTheCommandGivesThePlainMessage() {
        for (error in listOf(
            "Unknown control method entries.info",
            "unknown method entries.info",
            "Unknown command",
        )) {
            withEngineError(error) {
                assertEquals(notAvailable, failureText(LoopbackApi { "http://peartube.ipc" }.entryInfo("sample", read = true)))
            }
        }
    }

    @Test
    fun theStreamedSearchGivesThePlainMessageToo() = withEngineError("Unknown streaming method search.sources") {
        val result = LoopbackApi { "http://peartube.ipc" }.requestJson("POST", "/v1/search/sources", JSONObject())
        assertEquals(notAvailable, failureText(result))
    }

    @Test
    fun otherEngineErrorsKeepTheirText() = withEngineError("No such entry") {
        assertEquals("No such entry", failureText(LoopbackApi { "http://peartube.ipc" }.entryInfo("sample")))
    }

    @Test
    fun virtualBaseWithoutABridgeIsStillStarting() = runBlocking {
        val text = failureText(LoopbackApi { "http://peartube.ipc" }.entryInfo("sample"))
        assertEquals("The local peer engine is still starting. Wait a moment and try again.", text)
    }

    @Test
    fun networkErrorsDoNotShowTheRawException() = runBlocking {
        val port = ServerSocket(0).use { it.localPort }
        val text = failureText(LoopbackApi { "http://127.0.0.1:$port" }.entryInfo("sample"))
        assertEquals("Could not reach the local peer engine.", text)
    }
}
