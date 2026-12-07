package com.peartube.shared

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import to.holepunch.bare.stow.host.Frame
import to.holepunch.bare.stow.host.FrameDecoder
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArrayList

class PearTubeIpcTest {
    private fun toHex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private fun fromHex(hex: String): ByteArray {
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }

    @Test
    fun codecsMatchAll11CanonicalCrossLanguageWireFixtures() {
        val openReqHex =
            "037032700e696d64623a7474303133333039334061616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161040102030404706c6179"
        val openReq = MediaOpenReq(
            kind = "p2p",
            key = "imdb:tt0133093",
            blobs = "a".repeat(64),
            blobSpec = byteArrayOf(1, 2, 3, 4),
            purpose = "play",
        )
        assertEquals(openReqHex, toHex(openReq.encode()))
        val decOpenReq = MediaOpenReq.decode(fromHex(openReqHex))
        assertEquals("imdb:tt0133093", decOpenReq.key)
        assertArrayEquals(byteArrayOf(1, 2, 3, 4), decOpenReq.blobSpec)

        val openResHex = "0107fe000020000a617564696f2f666c616304666c61630b3031202d20582e666c6163"
        val openRes = MediaOpenRes(
            handle = 7L,
            size = 1_048_576L,
            seekable = true,
            mime = "audio/flac",
            ext = "flac",
            suggestedFilename = "01 - X.flac",
        )
        assertEquals(openResHex, toHex(openRes.encode()))
        assertEquals(openRes, MediaOpenRes.decode(fromHex(openResHex)))

        val liveResHex = "0008010a766964656f2f6d70327402747300"
        val liveRes = MediaOpenRes(
            handle = 8L,
            size = -1L,
            seekable = false,
            mime = "video/mp2t",
            ext = "ts",
            suggestedFilename = "",
        )
        assertEquals(liveResHex, toHex(liveRes.encode()))
        assertEquals(liveRes, MediaOpenRes.decode(fromHex(liveResHex)))

        val readReqHex = "07fe00000800fe00000800"
        val readReq = MediaReadReq(handle = 7L, offset = 524_288L, length = 524_288L)
        assertEquals(readReqHex, toHex(readReq.encode()))
        assertEquals(readReq, MediaReadReq.decode(fromHex(readReqHex)))

        assertEquals("07", toHex(MediaCloseReq(7L).encode()))
        assertEquals(7L, MediaCloseReq.decode(fromHex("07")).handle)

        assertEquals("01", toHex(OkRes(true).encode()))
        assertTrue(OkRes.decode(fromHex("01")).ok)

        val artReqHex =
            "03703270406262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626200"
        val artReq = ArtGetReq(kind = "p2p", id = "b".repeat(64), provider = "")
        assertEquals(artReqHex, toHex(artReq.encode()))
        assertEquals(artReq, ArtGetReq.decode(fromHex(artReqHex)))

        val artResHex = "010a696d6167652f7765627005226162632204deadbeef"
        val artRes = ArtGetRes(found = true, mime = "image/webp", etag = "\"abc\"", bytes = fromHex("deadbeef"))
        assertEquals(artResHex, toHex(artRes.encode()))
        val decArtRes = ArtGetRes.decode(fromHex(artResHex))
        assertTrue(decArtRes.found)
        assertEquals("image/webp", decArtRes.mime)
        assertEquals("\"abc\"", decArtRes.etag)
        assertArrayEquals(fromHex("deadbeef"), decArtRes.bytes)

        val controlReqHex = "06737461747573027b7d"
        assertEquals(controlReqHex, toHex(ControlReq("status", "{}").encode()))
        assertEquals(ControlReq("status", "{}"), ControlReq.decode(fromHex(controlReqHex)))

        val controlResHex = "0b7b227065657273223a347d"
        assertEquals(controlResHex, toHex(ControlRes("{\"peers\":4}").encode()))
        assertEquals(ControlRes("{\"peers\":4}"), ControlRes.decode(fromHex(controlResHex)))

        val eventMsgHex = "06757064617465027b7d"
        assertEquals(eventMsgHex, toHex(EventMsg("update", "{}").encode()))
        assertEquals(EventMsg("update", "{}"), EventMsg.decode(fromHex(eventMsgHex)))
    }

    @Test
    fun frameDecoderHandlesSplitLargeFramesWithoutCorruption() {
        val decoder = FrameDecoder()
        val payload = ByteArray(512 * 1024) { ((it * 31 + 7) and 0xff).toByte() }
        val wire = Frame.encode(Frame.USER, payload)
        val out = mutableListOf<Pair<Byte, ByteArray>>()
        var offset = 0
        val step = 4096
        while (offset < wire.size) {
            val end = minOf(wire.size, offset + step)
            out += decoder.feed(wire.copyOfRange(offset, end))
            offset = end
        }
        assertEquals(1, out.size)
        assertEquals(Frame.USER, out[0].first)
        assertArrayEquals(payload, out[0].second)
    }

    @Test
    fun engineBridgeBinaryHrpcHandlesControlMediaStreamCancelAndEvents() = runBlocking {
        val payload = ByteArray(150_000) { ((it * 17 + 3) and 0xff).toByte() }
        val cancelledIds = CopyOnWriteArrayList<Long>()
        val closedHandles = CopyOnWriteArrayList<Long>()
        val receivedEvents = CopyOnWriteArrayList<Pair<String, JSONObject>>()

        val stopSignal = CompletableDeferred<Unit>()
        lateinit var deliverToClient: (ByteArray) -> Unit

        fun encodeResponse(id: Long, data: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + data.size)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(0L)
            enc.buffer(data)
            return BareRpcWire.frame(enc.toByteArray())
        }

        fun encodeStreamOpen(id: Long): ByteArray {
            val enc = CompactEncoder(16)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(BareRpcWire.STREAM_OPEN)
            return BareRpcWire.frame(enc.toByteArray())
        }

        fun encodeStreamChunk(id: Long, chunk: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + chunk.size)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DATA)
            enc.buffer(chunk)
            return BareRpcWire.frame(enc.toByteArray())
        }

        fun encodeStreamEnd(id: Long): ByteArray {
            val enc = CompactEncoder(16)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_END)
            return BareRpcWire.frame(enc.toByteArray())
        }

        val fakeTransport = object : EngineTransport {
            override val supportsBinaryRpc: Boolean = true

            override suspend fun sendBytes(data: ByteArray) {
                val dec = CompactDecoder(data, 4, data.size)
                val msgType = dec.uint()
                val id = dec.uint()
                when (msgType) {
                    BareRpcWire.TYPE_REQUEST -> {
                        val cmd = dec.uint()
                        dec.uint() // stream
                        val body = dec.buffer()
                        when (cmd) {
                            PearTubeIpcCommands.CONTROL_CALL -> {
                                val req = ControlReq.decode(body)
                                val res = ControlRes(JSONObject().put("echo", req.method).toString())
                                deliverToClient(encodeResponse(id, res.encode()))
                            }
                            PearTubeIpcCommands.MEDIA_OPEN -> {
                                val res = MediaOpenRes(
                                    handle = 42L,
                                    size = payload.size.toLong(),
                                    seekable = true,
                                    mime = "audio/flac",
                                    ext = "flac",
                                    suggestedFilename = "track.flac",
                                )
                                deliverToClient(encodeResponse(id, res.encode()))
                            }
                            PearTubeIpcCommands.MEDIA_READ -> {
                                val req = MediaReadReq.decode(body)
                                deliverToClient(encodeStreamOpen(id))
                                val start = req.offset.toInt()
                                val end = minOf(payload.size, start + req.length.toInt())
                                var cur = start
                                while (cur < end) {
                                    val next = minOf(end, cur + 60 * 1024)
                                    deliverToClient(encodeStreamChunk(id, payload.copyOfRange(cur, next)))
                                    cur = next
                                }
                                deliverToClient(encodeStreamEnd(id))
                            }
                            PearTubeIpcCommands.MEDIA_CLOSE -> {
                                val req = MediaCloseReq.decode(body)
                                closedHandles += req.handle
                                deliverToClient(encodeResponse(id, OkRes(true).encode()))
                            }
                            PearTubeIpcCommands.ART_GET -> {
                                val res = ArtGetRes(true, "image/webp", "\"aa\"", byteArrayOf(1, 2, 3))
                                deliverToClient(encodeResponse(id, res.encode()))
                            }
                        }
                    }
                    BareRpcWire.TYPE_CANCEL -> {
                        cancelledIds += id
                    }
                }
            }

            override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                deliverToClient = onBytes
                // Emit a worker-event push
                val evFrame = BareRpcWire.encodeRequest(
                    0L,
                    PearTubeIpcCommands.WORKER_EVENT,
                    EventMsg("update", JSONObject().put("peers", 3).toString()).encode(),
                )
                onBytes(evFrame)
                stopSignal.await()
            }
        }

        val bridge = EngineBridge(
            transport = fakeTransport,
            onEvent = { ev, msg -> receivedEvents += ev to msg },
        )
        val reader = launch(Dispatchers.IO) { bridge.read() }

        // 1. Control call
        val reply = bridge.call("status") as JSONObject
        assertEquals("status", reply.getString("echo"))

        // 2. Art fetch
        val art = bridge.artGet(ArtGetReq("p2p", "a".repeat(64)))
        assertTrue(art.found)
        assertArrayEquals(byteArrayOf(1, 2, 3), art.bytes)

        // 3. DirectByteBuffer ByteSource streaming read + release
        val source = IpcByteSource(bridge, "album:test:s01e01")
        val direct = ByteBuffer.allocateDirect(100_000)
        val n = source.readAt(12_345L, direct, 100_000)
        assertEquals(100_000, n)
        val got = ByteArray(100_000)
        direct.flip()
        direct.get(got)
        assertArrayEquals(payload.copyOfRange(12_345, 112_345), got)
        source.release()

        // Wait briefly for detached mediaClose + worker event delivery
        Thread.sleep(50)
        assertTrue(closedHandles.contains(42L))
        assertTrue(receivedEvents.any { it.first == "update" && it.second.optInt("peers") == 3 })

        stopSignal.complete(Unit)
        reader.join()
    }

    @Test
    fun titleArtUrlSendsTheHashRequestToAnEngineWithoutTitleArt() = runBlocking {
        val hash = "7".repeat(64)
        val url = "http://peartube.ipc/v1/poster/tt0133093?hash=$hash"

        // Returns the art requests that one image load sends to an engine.
        suspend fun requestsFor(titleArt: Boolean): List<ArtGetReq> {
            val received = CopyOnWriteArrayList<ArtGetReq>()
            val stopSignal = CompletableDeferred<Unit>()
            lateinit var deliverToClient: (ByteArray) -> Unit
            val transport = object : EngineTransport {
                override val supportsBinaryRpc: Boolean = true
                override val supportsTitleArt: Boolean = titleArt

                override suspend fun sendBytes(data: ByteArray) {
                    val dec = CompactDecoder(data, 4, data.size)
                    if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                    val id = dec.uint()
                    val cmd = dec.uint()
                    dec.uint() // stream
                    val body = dec.buffer()
                    if (cmd != PearTubeIpcCommands.ART_GET) return
                    received += ArtGetReq.decode(body)
                    val enc = CompactEncoder(64)
                    enc.uint(BareRpcWire.TYPE_RESPONSE)
                    enc.uint(id)
                    enc.bool(false)
                    enc.uint(0L)
                    enc.buffer(ArtGetRes(true, "image/webp", "\"$hash\"", byteArrayOf(1, 2, 3)).encode())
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
                // The fake bytes are not an image, so the load returns null; the requests are what count here.
                com.peartube.app.ExternalImageCache.loadBitmap(url)
            } finally {
                ActiveEngineBridge.clearIf(bridge)
                com.peartube.app.ExternalImageCache.clearNegativeCache()
                stopSignal.complete(Unit)
                reader.join()
            }
            return received.toList()
        }

        // The JS engine gets the title request, which falls back when the hash is not on the device.
        assertEquals(listOf(ArtGetReq("poster", "tt0133093:$hash", "")), requestsFor(titleArt = true))
        // The Rust engine answers only P2P hash requests, so it gets the known hash.
        assertEquals(listOf(ArtGetReq("p2p", hash, "")), requestsFor(titleArt = false))
        // URLs that are not title art keep their request.
        val thumb = ArtGetReq("discover-thumb", "abc", "")
        assertEquals(thumb, engineArtReq(thumb, supportsTitleArt = false))
        assertEquals(ArtGetReq("poster", "tt0133093", ""), engineArtReq(ArtGetReq("poster", "tt0133093", ""), false))
    }

    @Test
    fun routeMappingAndMediaClassificationRules() {
        assertTrue(isP2PMediaTarget("album:1:s01e01", "http://127.0.0.1:49343/?key=aaa"))
        assertTrue(isP2PMediaTarget("imdb:tt0133093", ""))
        assertFalse(isP2PMediaTarget("imdb:tt0133093", "http://127.0.0.1:8175/?key=aaa", locked = true))
        assertFalse(isP2PMediaTarget("ext:tok1", "http://127.0.0.1:8174/v1/external/stream/tok1"))
        assertFalse(isP2PMediaTarget("disc:yt:1", "http://127.0.0.1:8174/v1/discover/stream/1"))
        assertFalse(isP2PMediaTarget("clip:remote", "https://cdn.example.com/a.mp4"))

        val p2pArt = parseIpcArtUrl("http://127.0.0.1:8174/v1/art/${"a".repeat(64)}")
        assertNotNull(p2pArt)
        assertEquals("p2p", p2pArt!!.kind)
        assertEquals("a".repeat(64), p2pArt.id)

        val provThumb = parseIpcArtUrl("http://127.0.0.1:8174/v1/providers/youtube/thumb/abc123")
        assertNotNull(provThumb)
        assertEquals("provider-thumb", provThumb!!.kind)
        assertEquals("youtube", provThumb.provider)
        assertEquals("abc123", provThumb.id)

        // Title art goes over IPC too; a P2P miss maps to the clearnet copy of the same title.
        val titlePoster = parseIpcArtUrl("http://peartube.ipc/v1/poster/tt0133093")
        assertEquals(ArtGetReq("poster", "tt0133093", ""), titlePoster)
        assertEquals(
            "https://images.metahub.space/poster/medium/tt0133093/img",
            com.peartube.app.ExternalImageCache.clearnetArtUrl(titlePoster!!),
        )
        assertEquals(ArtGetReq("logo", "tt0133093", ""), parseIpcArtUrl("http://127.0.0.1:8174/v1/logo/tt0133093"))
        assertEquals(
            "https://images.metahub.space/background/medium/tt0133093/img",
            com.peartube.app.ExternalImageCache.clearnetArtUrl(ArtGetReq("backdrop", "tt0133093", "")),
        )
        assertNull(com.peartube.app.ExternalImageCache.clearnetArtUrl(p2pArt))
        assertNull(parseIpcArtUrl("http://127.0.0.1:8174/v1/poster/tt0133093x"))
        // A known art hash travels as `<tt>:<hash>`; the clearnet fallback still names only the title.
        val hash = "7".repeat(64)
        val hinted = parseIpcArtUrl("http://peartube.ipc/v1/poster/tt0133093?hash=$hash")
        assertEquals(ArtGetReq("poster", "tt0133093:$hash", ""), hinted)
        assertEquals(ArtGetReq("backdrop", "tt0133093:$hash", ""), parseIpcArtUrl("/v1/backdrop/tt0133093?hash=$hash"))
        assertEquals(
            "https://images.metahub.space/poster/medium/tt0133093/img",
            com.peartube.app.ExternalImageCache.clearnetArtUrl(hinted!!),
        )
        assertEquals(ArtGetReq("poster", "tt0133093", ""), parseIpcArtUrl("/v1/poster/tt0133093?hash=nothex"))

        assertNull(parseIpcArtUrl("https://images.metahub.space/poster/medium/tt0133093/img"))

        val feed = mapLoopbackRouteToHrpc("GET", "/v1/discover/feed?limit=25&refresh=1&source=youtube")
        assertNotNull(feed)
        assertEquals("discover.feed", feed!!.first)
        assertEquals(25L, feed.second.getLong("limit"))
        assertTrue(feed.second.getBoolean("refresh"))
        assertEquals("youtube", feed.second.getString("source"))

        val browse = mapLoopbackRouteToHrpc("POST", "/v1/providers/soulseek/browse", JSONObject().put("peer", "alice"))
        assertNotNull(browse)
        assertEquals("providers.browse", browse!!.first)
        assertEquals("soulseek", browse.second.getString("name"))
        assertEquals("alice", browse.second.getString("peer"))

        val delCreator = mapLoopbackRouteToHrpc("DELETE", "/v1/discover/creators/youtube%3AUC123")
        assertNotNull(delCreator)
        assertEquals("discover.creators.delete", delCreator!!.first)
        assertEquals("youtube:UC123", delCreator.second.getString("id"))

        assertTrue(isPlayableEntryTarget("channel:${"a".repeat(64)}/imdb:tt15239678", "", locked = false, sourceKind = "channel", binaryRpcActive = true))
        assertFalse(isPlayableEntryTarget("channel:${"a".repeat(64)}/imdb:tt15239678", "", locked = false, sourceKind = "channel", binaryRpcActive = false))
        assertFalse(isPlayableEntryTarget("channel:${"a".repeat(64)}/imdb:tt15239678", "", locked = true, sourceKind = "channel", binaryRpcActive = true))
        assertFalse(isPlayableEntryTarget("ext:tok1", "", locked = false, sourceKind = "external", binaryRpcActive = true))
        assertTrue(isPlayableEntryTarget("ext:tok1", "http://127.0.0.1:8174/v1/external/stream/tok1", locked = false, sourceKind = "external", binaryRpcActive = false))
    }

    @Test
    fun bareRpcSessionAcknowledgesStreamOpenAndHandlesStreamClose() = runBlocking {
        // Simulates bare-rpc@2.0.0 RPCOutgoingStream: refuses to emit STREAM_DATA until
        // the client replies with TYPE_STREAM { id, STREAM_RESPONSE | STREAM_OPEN }.
        val ackedStreams = mutableListOf<Pair<Long, Long>>()
        lateinit var session: BareRpcSession
        val chunk1 = "hello ".toByteArray()
        val chunk2 = "dune".toByteArray()

        fun encodeResponseOpen(id: Long): ByteArray {
            val enc = CompactEncoder(16)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(BareRpcWire.STREAM_OPEN)
            return BareRpcWire.frame(enc.toByteArray())
        }

        fun encodeStreamData(id: Long, bytes: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + bytes.size)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DATA)
            enc.buffer(bytes)
            return BareRpcWire.frame(enc.toByteArray())
        }

        fun encodeStreamClose(id: Long): ByteArray {
            val enc = CompactEncoder(16)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_CLOSE)
            return BareRpcWire.frame(enc.toByteArray())
        }

        session = BareRpcSession(
            sendFrame = { frame ->
                val dec = CompactDecoder(frame, 4, frame.size)
                val msgType = dec.uint()
                val id = dec.uint()
                when (msgType) {
                    BareRpcWire.TYPE_REQUEST -> {
                        // Reply with RESPONSE(STREAM_OPEN) and wait for client ack before emitting data.
                        session.feed(encodeResponseOpen(id))
                    }
                    BareRpcWire.TYPE_STREAM -> {
                        val flags = dec.uint()
                        ackedStreams += id to flags
                        if (flags == (BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_OPEN)) {
                            session.feed(encodeStreamData(id, chunk1))
                            session.feed(encodeStreamData(id, chunk2))
                            // Close stream cleanly with STREAM_CLOSE (no STREAM_END, no STREAM_ERROR).
                            session.feed(encodeStreamClose(id))
                        }
                    }
                }
            },
            onEvent = { _, _ -> },
        )

        val stream = session.requestStream(PearTubeIpcCommands.MEDIA_READ, MediaReadReq(1L, 0L, 1024L).encode())
        val first = stream.next()
        val second = stream.next()
        val eof = stream.next()

        assertEquals(listOf(1L to (BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_OPEN)), ackedStreams)
        assertArrayEquals(chunk1, first)
        assertArrayEquals(chunk2, second)
        assertNull("STREAM_CLOSE without STREAM_ERROR must resolve as clean EOF", eof)
    }

    @Test
    fun bareRpcStreamCancelEmitsStreamDestroyOnlyNeverTypeCancel() {
        val sentFrames = mutableListOf<Pair<Long, Long>>()
        lateinit var session: BareRpcSession
        session = BareRpcSession(
            sendFrame = { frame ->
                val dec = CompactDecoder(frame, 4, frame.size)
                val msgType = dec.uint()
                val id = dec.uint()
                val detail = if (msgType == BareRpcWire.TYPE_STREAM) dec.uint() else id
                sentFrames += msgType to detail
            },
            onEvent = { _, _ -> },
        )

        val stream = session.requestStream(PearTubeIpcCommands.MEDIA_READ, MediaReadReq(7L, 0L, 8_000_000L).encode())
        stream.cancel("Seek")

        // Cancelling a response stream must NOT emit TYPE_CANCEL (4), which hrpc@4.3.2's
        // nested bare-rpc@1.5.0 rejects with UNKNOWN_MESSAGE and tears down the IPC pipe.
        assertFalse(
            "BareRpcIncomingStream.cancel() must never send TYPE_CANCEL (4)",
            sentFrames.any { it.first == BareRpcWire.TYPE_CANCEL },
        )
        assertTrue(
            "BareRpcIncomingStream.cancel() must send STREAM_RESPONSE | STREAM_DESTROY | STREAM_ERROR",
            sentFrames.any {
                it.first == BareRpcWire.TYPE_STREAM &&
                    it.second == (BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DESTROY or BareRpcWire.STREAM_ERROR)
            },
        )

        // A late RESPONSE(STREAM_OPEN) arriving after local cancel must also emit STREAM_DESTROY cleanly.
        val beforeLate = sentFrames.size
        val enc = CompactEncoder(16)
        enc.uint(BareRpcWire.TYPE_RESPONSE)
        enc.uint(stream.requestId)
        enc.bool(false)
        enc.uint(BareRpcWire.STREAM_OPEN)
        session.feed(BareRpcWire.frame(enc.toByteArray()))
        val afterLate = sentFrames.drop(beforeLate)
        assertEquals(
            listOf(
                BareRpcWire.TYPE_STREAM to
                    (BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DESTROY or BareRpcWire.STREAM_ERROR),
            ),
            afterLate,
        )
    }
}
