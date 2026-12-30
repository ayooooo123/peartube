package com.peartube.receiver

import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

private class FakeEngineTransport(
    private val responder: (method: String, params: JSONObject) -> Any?,
) : EngineTransport {
    val calls = mutableListOf<Pair<String, JSONObject>>()
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val id = req.getInt("id")
        val method = req.getString("method")
        val params = req.optJSONObject("params") ?: JSONObject()
        calls += method to params
        val result = responder(method, params)
        val resp = JSONObject().put("id", id).put("result", result ?: JSONObject.NULL)
        incoming.trySend(resp.toString())
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) {
            onLine(line)
        }
    }

    fun emitEvent(event: JSONObject) {
        incoming.trySend(event.toString())
    }

    fun close() {
        incoming.close()
    }

    override fun suspend() {}

    override fun resume() {}
}

class ReceiverWorkletSessionTest {
    @Test
    fun startNodeAndReceiverPassesUseReceiverKeyAndThenAttachesReceiver(): Unit = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-session-1-").toFile()
        try {
            val transport = FakeEngineTransport { method, _ ->
                when (method) {
                    "init" -> JSONObject().put("ok", true)
                    "start" -> JSONObject()
                        .put("tracker", "a".repeat(64))
                        .put("channel", "a".repeat(64))
                        .put("writer", "b".repeat(64))
                        .put("writable", true)
                        .put("blobs", "c".repeat(64))
                        .put("blobBytes", 0L)
                        .put("peers", 2L)
                        .put("lanPeers", 1L)
                        .put("apiUrl", "http://127.0.0.1:18200")
                    "receiverStart" -> JSONObject()
                        .put("deviceId", "tv-1")
                        .put("name", "Shield TV")
                        .put("publicKey", "d".repeat(64))
                        .put("port", 9443)
                        .put("pairCode", "123456")
                        .put("pairingUri", "peartube://receiver/127.0.0.1:9443")
                        .put("apiUrl", "http://127.0.0.1:18200")
                    else -> JSONObject()
                }
            }
            val session = ReceiverWorkletSession(storeDir = tempDir, transport = transport, autoRead = true)
            val settings = Settings(tracker = "a".repeat(64), cacheMaxGb = 8)
            val (status, recInfo) = session.startNodeAndReceiver(
                settings = settings,
                name = "Shield TV",
                openAuth = true,
                masterSeed = "e".repeat(64),
            )

            assertEquals(listOf("init", "start", "receiverStart"), transport.calls.map { it.first })
            val startParams = transport.calls[1].second
            assertTrue(startParams.getBoolean("useReceiverKey"))
            assertEquals(File(tempDir, "node").path, startParams.getString("storageDir"))
            assertEquals("e".repeat(64), startParams.getString("masterSeed"))

            assertEquals("http://127.0.0.1:18200", status.apiUrl)
            assertEquals("http://127.0.0.1:18200", recInfo.apiUrl)
            assertEquals("http://127.0.0.1:18200", session.apiUrl.value)
            assertTrue(session.accountModeActive)

            // Subsequent USB storage re-probe MUST NOT tear down or re-invoke receiverStart in account mode
            val again = session.ensureStarted(
                name = "Shield TV",
                openAuth = true,
                settings = settings,
                forceRefreshStorage = true,
            )
            assertEquals("tv-1", again.deviceId)
            assertEquals(3, transport.calls.size)

            transport.close()
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun ensureStartedDoesNotRestartWhileStreamingAndDispatchesAllEvents(): Unit = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-session-2-").toFile()
        var peerSwitch = false
        try {
            val transport = FakeEngineTransport { method, _ ->
                when (method) {
                    "init" -> JSONObject().put("ok", true)
                    "receiverStart" -> JSONObject()
                        .put("deviceId", "tv-2")
                        .put("name", "PearTube TV")
                        .put("apiUrl", "http://127.0.0.1:18300")
                    else -> JSONObject()
                }
            }
            val session = ReceiverWorkletSession(
                storeDir = tempDir,
                transport = transport,
                pickPeerDir = {
                    val name = if (peerSwitch) "usb-ssd" else "cast"
                    File(tempDir, name).apply { mkdirs() }
                },
                autoRead = true,
            )

            val first = session.ensureStarted(name = "PearTube TV", openAuth = true)
            assertEquals("tv-2", first.deviceId)
            assertEquals("http://127.0.0.1:18300", session.apiUrl.value)
            assertFalse(session.accountModeActive)

            // Simulate active playback while USB storage appears: ensureStarted must NOT restart!
            session.isStreaming = true
            peerSwitch = true
            session.ensureStarted(name = "PearTube TV", openAuth = true, forceRefreshStorage = true)
            assertEquals(listOf("init", "receiverStart"), transport.calls.map { it.first })

            // Verify event dispatch for account, sources, pair, vault, receiverCommand
            val collected = mutableListOf<ReceiverEvent>()
            val collectorJob = launch {
                session.events.collect { collected += it }
            }
            delay(40)
            transport.emitEvent(JSONObject().put("event", "traffic"))
            delay(40)
            assertEquals("speeds alone are not a library change", listOf<ReceiverEvent>(ReceiverEvent.Traffic), collected.toList())
            transport.emitEvent(JSONObject().put("event", "account"))
            transport.emitEvent(
                JSONObject()
                    .put("event", "sources")
                    .put("sources", JSONArray().put(SourceSpec("f".repeat(64), alias = "NAS").toJson())),
            )
            transport.emitEvent(
                JSONObject()
                    .put("event", "pair")
                    .put("pair", JSONObject().put("active", true).put("code", "PT-1234")),
            )
            transport.emitEvent(
                JSONObject()
                    .put("event", "vault")
                    .put("vault", JSONObject().put("configured", true).put("locked", false)),
            )
            transport.emitEvent(
                JSONObject()
                    .put("event", "receiverCommand")
                    .put("command", JSONObject().put("seq", 9L).put("action", "pause")),
            )
            delay(80)
            collectorJob.cancel()

            assertTrue(collected.any { it is ReceiverEvent.Account })
            assertTrue(collected.any { it is ReceiverEvent.Sources && it.list.size == 1 })
            assertTrue(collected.any { it is ReceiverEvent.Pair && it.status.active && it.status.code == "PT-1234" })
            assertTrue(collected.any { it is ReceiverEvent.Vault && it.status.configured && !it.status.locked })
            assertTrue(collected.any { it is ReceiverEvent.Command && it.command.action == "pause" && it.command.seq == 9L })

            transport.close()
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun startNodeAndReceiverForwardsVaultKeyAndSupportsChannelReopen(): Unit = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-session-3-").toFile()
        try {
            val discoveredChannel = "f".repeat(64)
            val transport = FakeEngineTransport { method, _ ->
                when (method) {
                    "init" -> JSONObject().put("ok", true)
                    "start" -> JSONObject()
                        .put("tracker", discoveredChannel)
                        .put("channel", discoveredChannel)
                        .put("writer", "b".repeat(64))
                        .put("writable", true)
                        .put("apiUrl", "http://127.0.0.1:18400")
                    "receiverStart" -> JSONObject()
                        .put("deviceId", "tv-3")
                        .put("name", "PearTube TV")
                        .put("apiUrl", "http://127.0.0.1:18400")
                    else -> JSONObject()
                }
            }
            val session = ReceiverWorkletSession(storeDir = tempDir, transport = transport, autoRead = true)
            val initialSettings = Settings(tracker = "", mnemonic = "alpha beta gamma delta", cacheMaxGb = 10)
            val (firstStatus, _) = session.startNodeAndReceiver(
                settings = initialSettings,
                name = "PearTube TV",
                openAuth = true,
                vaultKey = "vmk-hex-secret",
            )
            assertTrue(TvStateLogic.needsLinkedChannelReopen("", firstStatus.channel))
            val nextSettings = initialSettings.copy(tracker = firstStatus.channel)
            session.startNodeAndReceiver(
                settings = nextSettings,
                name = "PearTube TV",
                openAuth = true,
                vaultKey = "vmk-hex-secret",
            )

            val startCalls = transport.calls.filter { it.first == "start" }
            assertEquals(2, startCalls.size)
            assertEquals("", startCalls[0].second.getJSONObject("settings").getString("tracker"))
            assertEquals(discoveredChannel, startCalls[1].second.getJSONObject("settings").getString("tracker"))
            assertTrue(startCalls[1].second.getBoolean("useReceiverKey"))
            assertEquals("vmk-hex-secret", startCalls[1].second.getString("vaultKey"))

            transport.close()
        } finally {
            tempDir.deleteRecursively()
        }
    }
}
