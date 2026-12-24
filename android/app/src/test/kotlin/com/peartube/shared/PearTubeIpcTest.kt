package com.peartube.shared

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import com.peartube.app.Entry
import com.peartube.app.songFailureText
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
        // Completes when EngineBridge.read() attaches its receiver; replies wait for it instead of racing it.
        val client = CompletableDeferred<(ByteArray) -> Unit>()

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
                val deliverToClient = client.await()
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
                client.complete(onBytes)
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
        val got = ByteArray(100_000)
        var n = 0
        while (n < 100_000) {
            val read = source.readAt(12_345L + n, direct, 100_000 - n)
            assertTrue("Expected positive read, got $read", read > 0)
            direct.flip()
            direct.get(got, n, read)
            n += read
        }
        assertEquals(100_000, n)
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
            // Completes when EngineBridge.read() attaches its receiver; replies wait for it instead of racing it.
            val client = CompletableDeferred<(ByteArray) -> Unit>()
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
                    client.await()(BareRpcWire.frame(enc.toByteArray()))
                }

                override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                    client.complete(onBytes)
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

    @Test
    fun frameDecoderFeedSlicesHandlesFastPathCoalescedAndSplitSlices() {
        val f1 = Frame.encode(Frame.USER, ByteArray(128) { (it and 0xff).toByte() })
        val f2 = Frame.encode(Frame.CONTROL, """{"type":"ready"}""".toByteArray())
        val f3 = Frame.encode(Frame.USER, ByteArray(60 * 1024) { ((it * 7) and 0xff).toByte() })
        val combined = ByteArray(f1.size + f2.size + f3.size)
        System.arraycopy(f1, 0, combined, 0, f1.size)
        System.arraycopy(f2, 0, combined, f1.size, f2.size)
        System.arraycopy(f3, 0, combined, f1.size + f2.size, f3.size)

        // 1. Fast path: all three coalesced inside a padded slice with non-zero offset.
        val padded = ByteArray(17 + combined.size + 11)
        System.arraycopy(combined, 0, padded, 17, combined.size)
        val fastDec = FrameDecoder()
        val fastOut = mutableListOf<Pair<Byte, ByteArray>>()
        fastDec.feedSlices(padded, 17, combined.size) { tag, buf, off, len ->
            fastOut += tag to buf.copyOfRange(off, off + len)
        }
        assertEquals(3, fastOut.size)
        assertEquals(Frame.USER, fastOut[0].first)
        assertEquals(128, fastOut[0].second.size)
        assertEquals(Frame.CONTROL, fastOut[1].first)
        assertEquals(Frame.USER, fastOut[2].first)
        assertEquals(60 * 1024, fastOut[2].second.size)

        // 2. Staged path: split across odd chunk boundaries.
        val splitDec = FrameDecoder()
        val splitOut = mutableListOf<Pair<Byte, ByteArray>>()
        var pos = 0
        val stepSizes = intArrayOf(3, 5, 19, 4097, 13, 16384, 70000)
        var stepIdx = 0
        while (pos < combined.size) {
            val take = minOf(stepSizes[stepIdx % stepSizes.size], combined.size - pos)
            stepIdx++
            splitDec.feedSlices(combined, pos, take) { tag, buf, off, len ->
                splitOut += tag to buf.copyOfRange(off, off + len)
            }
            pos += take
        }
        assertEquals(fastOut.size, splitOut.size)
        for (i in fastOut.indices) {
            assertEquals(fastOut[i].first, splitOut[i].first)
            assertArrayEquals(fastOut[i].second, splitOut[i].second)
        }
    }

    @Test
    fun directRingMediaStreamBackpressureWrapAroundOverflowAndPoolReuse() = runBlocking {
        DirectRingPool.clearForTest()
        OverflowSlabPool.clearForTest()

        val sentStreamFlags = mutableListOf<Long>()
        val session = BareRpcSession(
            sendFrame = { frame ->
                val dec = CompactDecoder(frame, 4, frame.size)
                val msgType = dec.uint()
                dec.uint() // id
                if (msgType == BareRpcWire.TYPE_STREAM) {
                    sentStreamFlags += dec.uint()
                }
            },
            onEvent = { _, _ -> },
        )

        fun encodeDataFrame(id: Long, bytes: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + bytes.size)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DATA)
            enc.buffer(bytes)
            return BareRpcWire.frame(enc.toByteArray())
        }

        fun encodeEndFrame(id: Long): ByteArray {
            val enc = CompactEncoder(16)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_END)
            return BareRpcWire.frame(enc.toByteArray())
        }

        // Small ring (1024 B) so we deterministically exercise PAUSE, overflow spill, wrap-around, and RESUME.
        val stream = session.requestMediaStream(
            command = PearTubeIpcCommands.MEDIA_READ,
            payload = MediaReadReq(1L, 0L, 4096L).encode(),
            ringCapacity = 1024,
            pauseHighWater = 768,
            resumeLowWater = 256,
        )

        val expected = ByteArray(2500) { ((it * 31 + 7) and 0xff).toByte() }
        // Push 400 B (below 768 high-water -> no PAUSE yet)
        session.feed(encodeDataFrame(stream.requestId, expected.copyOfRange(0, 400)))
        assertEquals(emptyList<Long>(), sentStreamFlags)

        // Push 500 B (total 900 >= 768 -> exactly one STREAM_PAUSE)
        val frame2 = encodeDataFrame(stream.requestId, expected.copyOfRange(400, 900))
        // Split frame2 across two slices to cover staged in-place STREAM_DATA decode too.
        session.feed(frame2, 0, 7)
        session.feed(frame2, 7, frame2.size - 7)
        assertEquals(listOf(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_PAUSE), sentStreamFlags)

        // Push 700 B more while paused (total 1600 > 1024 ring -> spills into OverflowSlabPool, NO duplicate PAUSE)
        session.feed(encodeDataFrame(stream.requestId, expected.copyOfRange(900, 1600)))
        assertEquals(
            "Must never send duplicate STREAM_PAUSE while already paused",
            listOf(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_PAUSE),
            sentStreamFlags,
        )

        // Drain 1400 B -> buffered drops to 200 <= 256 -> emits exactly one STREAM_RESUME and returns overflow slab.
        val dest = ByteBuffer.allocateDirect(1400)
        val read1 = stream.readInto(dest, 1400)
        assertEquals(1400, read1)
        val got1 = ByteArray(1400)
        dest.flip()
        dest.get(got1)
        assertArrayEquals(expected.copyOfRange(0, 1400), got1)
        assertEquals(
            listOf(
                BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_PAUSE,
                BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_RESUME,
            ),
            sentStreamFlags,
        )
        assertTrue("Overflow slab must be returned to pool", OverflowSlabPool.pooledCountForTest() >= 1)

        // Push remaining 900 B (200 B left in ring + 900 B = 1100 B, wrapping past 1024) + END.
        session.feed(encodeDataFrame(stream.requestId, expected.copyOfRange(1600, 2500)))
        session.feed(encodeEndFrame(stream.requestId))

        val dest2 = ByteBuffer.allocateDirect(1200)
        val read2 = stream.readInto(dest2, 1200)
        assertEquals(1100, read2)
        val got2 = ByteArray(1100)
        dest2.flip()
        dest2.get(got2)
        assertArrayEquals(expected.copyOfRange(1400, 2500), got2)
        assertEquals(0, stream.readInto(dest2.apply { clear() }, 1200))

        // Verify default 2 MiB direct slab pooling and reuse across seeks.
        val s1 = session.requestMediaStream(PearTubeIpcCommands.MEDIA_READ, MediaReadReq(2L, 0L, 10_000L).encode())
        assertEquals(0, DirectRingPool.pooledCountForTest())
        s1.cancel("Seek")
        assertEquals(1, DirectRingPool.pooledCountForTest())

        val s2 = session.requestMediaStream(PearTubeIpcCommands.MEDIA_READ, MediaReadReq(2L, 5000L, 5000L).encode())
        assertEquals("Second stream must reuse pooled 2 MiB direct slab", 0, DirectRingPool.pooledCountForTest())
        s2.cancel("Done")
        assertEquals(1, DirectRingPool.pooledCountForTest())
    }

    @Test
    fun ipcByteSourceWakesImmediatelyOnFirstSeekChunkAndReusesStreamSequentially() = runBlocking {
        val stopSignal = CompletableDeferred<Unit>()
        val mediaReadOffsets = CopyOnWriteArrayList<Long>()
        val streamIds = CopyOnWriteArrayList<Long>()
        // Completes when EngineBridge.read() attaches its receiver; replies wait for it instead of racing it.
        val client = CompletableDeferred<(ByteArray) -> Unit>()

        val firstChunk = ByteArray(60 * 1024) { ((it + 3) and 0xff).toByte() }
        val secondChunk = ByteArray(60 * 1024) { ((it + 9) and 0xff).toByte() }

        fun encodeResponse(id: Long, body: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + body.size)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(0L)
            enc.buffer(body)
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

        val transport = object : EngineTransport {
            override val supportsBinaryRpc: Boolean = true

            override suspend fun sendBytes(data: ByteArray) {
                val deliverToClient = client.await()
                val dec = CompactDecoder(data, 4, data.size)
                if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                val id = dec.uint()
                val cmd = dec.uint()
                dec.uint() // stream
                val body = dec.buffer()
                when (cmd) {
                    PearTubeIpcCommands.MEDIA_OPEN -> {
                        val res = MediaOpenRes(99L, 10_000_000L, true, "video/x-matroska", "mkv", "movie.mkv")
                        deliverToClient(encodeResponse(id, res.encode()))
                    }
                    PearTubeIpcCommands.MEDIA_READ -> {
                        val req = MediaReadReq.decode(body)
                        mediaReadOffsets += req.offset
                        streamIds += id
                        // Deliver ONLY the first 60 KiB chunk (leave stream open, do not fill 512 KiB).
                        deliverToClient(encodeStreamChunk(id, firstChunk))
                    }
                    PearTubeIpcCommands.MEDIA_CLOSE -> {
                        deliverToClient(encodeResponse(id, OkRes(true).encode()))
                    }
                }
            }

            override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                client.complete(onBytes)
                stopSignal.await()
            }
        }

        val bridge = EngineBridge(transport = transport, onEvent = { _, _ -> })
        val reader = launch(Dispatchers.IO) { bridge.read() }
        val source = IpcByteSource(bridge, "imdb:tt15239678")
        try {
            val dest = ByteBuffer.allocateDirect(512 * 1024)
            // Seek to 500_000L requesting 512 KiB: must return immediately with first 60 KiB chunk.
            val n1 = source.readAt(500_000L, dest, 512 * 1024)
            assertEquals(firstChunk.size, n1)
            val got1 = ByteArray(n1)
            dest.flip()
            dest.get(got1)
            assertArrayEquals(firstChunk, got1)
            assertEquals(listOf(500_000L), mediaReadOffsets.toList())

            // Push second chunk on the SAME open stream; sequential read must reuse it (no second MEDIA_READ).
            client.await()(encodeStreamChunk(streamIds.first(), secondChunk))
            val n2 = source.readAt(500_000L + firstChunk.size, dest, 512 * 1024)
            assertEquals(secondChunk.size, n2)
            val got2 = ByteArray(n2)
            dest.flip()
            dest.get(got2)
            assertArrayEquals(secondChunk, got2)
            assertEquals("Sequential read must reuse continuous stream", listOf(500_000L), mediaReadOffsets.toList())
        } finally {
            source.release()
            stopSignal.complete(Unit)
            reader.join()
        }
    }

    /** A song that no reachable device holds: the open works and the read gets no bytes. */
    @Test
    fun ipcByteSourceKeepsWhyAReadFailedUntilAReadWorks() = runBlocking {
        val stopSignal = CompletableDeferred<Unit>()
        val client = CompletableDeferred<(ByteArray) -> Unit>()
        var holderOnline = false
        val transport = object : EngineTransport {
            override val supportsBinaryRpc: Boolean = true

            override suspend fun sendBytes(data: ByteArray) {
                val dec = CompactDecoder(data, 4, data.size)
                if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                val id = dec.uint()
                val enc = CompactEncoder(256)
                when (dec.uint()) {
                    PearTubeIpcCommands.MEDIA_OPEN -> {
                        enc.uint(BareRpcWire.TYPE_RESPONSE)
                        enc.uint(id)
                        enc.bool(false)
                        enc.uint(0L)
                        enc.buffer(MediaOpenRes(7L, 1_000L, true, "audio/flac", "flac", "a.flac").encode())
                    }
                    PearTubeIpcCommands.MEDIA_READ -> {
                        if (!holderOnline) return
                        enc.uint(BareRpcWire.TYPE_STREAM)
                        enc.uint(id)
                        enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DATA)
                        enc.buffer(ByteArray(100))
                    }
                    else -> return
                }
                client.await()(BareRpcWire.frame(enc.toByteArray()))
            }

            override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                client.complete(onBytes)
                stopSignal.await()
            }
        }
        val bridge = EngineBridge(transport = transport, onEvent = { _, _ -> })
        val reader = launch(Dispatchers.IO) { bridge.read() }
        val source = IpcByteSource(bridge, "album:test:s01e01", readTimeoutMs = 200L)
        try {
            val dest = ByteBuffer.allocateDirect(1_000)
            assertEquals(-1, source.readAt(0L, dest, 1_000))
            val failure = source.failure!!
            assertTrue(failure.timedOut)
            val song = Entry(key = "a", id = "a", title = "a", size = 1_000L, sha256 = "", local = false, streamUrl = "")
            fun text(entry: Entry) = songFailureText(failure, entry)
            assertEquals("Not on this phone, and no device that has it answered", text(song))
            assertEquals("Only partly on this phone, and no device that has the rest answered", text(song.copy(cachedBytes = 999L)))
            assertEquals("Still downloading, and no device that has it answered", text(song.copy(cachedBytes = 999L, pinned = true)))
            assertEquals("This phone has the song but could not read it in time", text(song.copy(cachedBytes = 1_000L)))

            assertEquals(-1, source.readAt(0L, dest, 1_000))
            assertEquals("a second failure keeps the first one's start", failure.sinceNanos, source.failure!!.sinceNanos)

            holderOnline = true
            assertEquals(100, source.readAt(0L, dest, 1_000))
            assertNull(source.failure)
        } finally {
            source.release()
            stopSignal.complete(Unit)
            reader.join()
        }
    }

    @Test
    fun engineBridgeSurvivesOverOneThousandIpcDeliveriesIncludingCatalogBrowseShelves() = runBlocking {
        val deliveries = java.util.concurrent.atomic.AtomicInteger(0)
        val workerEvents = java.util.concurrent.atomic.AtomicInteger(0)
        val stopSignal = CompletableDeferred<Unit>()
        val startedSignal = CompletableDeferred<Unit>()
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

        val transport = object : EngineTransport {
            override val supportsBinaryRpc: Boolean = true

            override suspend fun sendBytes(data: ByteArray) {
                val dec = CompactDecoder(data, 4, data.size)
                if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                val id = dec.uint()
                val cmd = dec.uint()
                dec.uint() // stream
                val body = dec.buffer()
                if (cmd != PearTubeIpcCommands.CONTROL_CALL) return
                val req = ControlReq.decode(body)
                if (req.method != "catalog.browse") return
                val params = JSONObject(req.paramsJson)
                val shelfTag = params.optString("genre", "top").ifBlank { "top" }
                val itemsArr = org.json.JSONArray()
                for (idx in 0 until 12) {
                    val imdb = "tt%07d".format(java.util.Locale.ROOT, id.toInt() * 100 + idx)
                    itemsArr.put(
                        JSONObject()
                            .put("id", "imdb:$imdb")
                            .put("imdbId", imdb)
                            .put("type", params.optString("type", "movie"))
                            .put("title", "Film $shelfTag #$idx")
                            .put("year", 2020 + (idx % 5))
                            .put("poster", "/v1/poster/$imdb"),
                    )
                }
                val payloadJson = JSONObject()
                    .put("source", "p2p-catalog")
                    .put("items", itemsArr)
                    .toString()
                val frame = encodeResponse(id, ControlRes(payloadJson).encode())
                // Split each shelf response across ~35+ small chunks (mirroring NativeTransport delivery callbacks).
                var off = 0
                val chunkBytes = 64
                while (off < frame.size) {
                    val end = minOf(frame.size, off + chunkBytes)
                    deliveries.incrementAndGet()
                    deliverToClient(frame.copyOfRange(off, end))
                    off = end
                }
            }

            override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                deliverToClient = onBytes
                // Deliver 600 initial worker events (> ART's 512 JNI local ref limit) before catalog shelf requests.
                for (i in 0 until 600) {
                    val evFrame = BareRpcWire.encodeRequest(
                        0L,
                        PearTubeIpcCommands.WORKER_EVENT,
                        EventMsg("update", JSONObject().put("seq", i).toString()).encode(),
                    )
                    deliveries.incrementAndGet()
                    onBytes(evFrame)
                }
                startedSignal.complete(Unit)
                stopSignal.await()
            }
        }

        val bridge = EngineBridge(
            transport = transport,
            onEvent = { ev, _ -> if (ev == "update") workerEvents.incrementAndGet() },
        )
        val reader = launch(Dispatchers.IO) { bridge.read() }
        try {
            startedSignal.await()
            val shelves = CatalogShelfLogic.HOME_SHELF_SPECS
            assertEquals(20, shelves.size)
            for (spec in shelves) {
                val path = "/v1/catalog/browse?type=${spec.type}&list=${spec.list}" +
                    if (spec.genre.isNotBlank()) "&genre=${spec.genre}" else ""
                val mapped = mapLoopbackRouteToHrpc("GET", path)
                assertNotNull("Expected HRPC mapping for $path", mapped)
                val raw = bridge.controlCallRaw(mapped!!.first, mapped.second)
                val parsed = com.peartube.app.CatalogBrowseResult.from(JSONObject(raw), "http://peartube.ipc")
                assertEquals("p2p-catalog", parsed.source)
                assertEquals("Shelf ${spec.id} must receive all 12 items after >512 IPC deliveries", 12, parsed.items.size)
            }
            assertEquals(600, workerEvents.get())
            assertTrue("Expected > 1000 total IPC deliveries, got ${deliveries.get()}", deliveries.get() > 1_000)
        } finally {
            stopSignal.complete(Unit)
            reader.join()
        }
    }
}
