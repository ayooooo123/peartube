package com.peartube.receiver

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvReceiverInfoAndCommandTest {
    @Test
    fun parsesTvReceiverInfoWithApiUrlAndNestedState() {
        val json = JSONObject()
            .put("deviceId", "dev-tv-1")
            .put("name", "Living Room TV")
            .put("publicKey", "ab".repeat(32))
            .put("port", 9443)
            .put("pairCode", "481920")
            .put("pairingUri", "peartube://receiver/127.0.0.1:9443")
            .put("storageFreeBytes", 64_000_000_000L)
            .put("externalStorage", true)
            .put("apiUrl", "http://127.0.0.1:18174")
            .put(
                "state",
                JSONObject()
                    .put("mode", "private-p2p")
                    .put("p2pPeers", 7L),
            )

        val info = TvReceiverInfo.from(json)
        assertEquals("dev-tv-1", info.deviceId)
        assertEquals("Living Room TV", info.name)
        assertEquals("ab".repeat(32), info.publicKey)
        assertEquals(9443, info.port)
        assertEquals("481920", info.pairCode)
        assertEquals("peartube://receiver/127.0.0.1:9443", info.pairingUri)
        assertEquals("private-p2p", info.mode)
        assertEquals(7L, info.p2pPeers)
        assertEquals(64_000_000_000L, info.storageFreeBytes)
        assertTrue(info.externalStorage)
        assertEquals("http://127.0.0.1:18174", info.apiUrl)
    }

    @Test
    fun parsesTvReceiverInfoHandlesMissingAndEmptyApiUrl() {
        val missing = TvReceiverInfo.from(JSONObject().put("name", "TV"))
        assertNull(missing.apiUrl)
        assertNull(missing.mode)
        assertFalse(missing.externalStorage)

        val empty = TvReceiverInfo.from(
            JSONObject()
                .put("apiUrl", "")
                .put("state", JSONObject().put("mode", "")),
        )
        assertNull(empty.apiUrl)
        assertNull(empty.mode)

        val nullJson = TvReceiverInfo.from(JSONObject().put("apiUrl", JSONObject.NULL))
        assertNull(nullJson.apiUrl)
    }

    @Test
    fun parsesTvCommandsAndFallbacks() {
        val load = TvCommand.from(
            JSONObject()
                .put("seq", 12L)
                .put("action", "load")
                .put("mode", "p2p")
                .put("streamUrl", "http://127.0.0.1:8175/stream/1")
                .put("startPositionMs", 42_000L)
                .put("entry", JSONObject().put("title", "Blade Runner 2049")),
        )
        assertEquals(12L, load.seq)
        assertEquals("load", load.action)
        assertEquals("Blade Runner 2049", load.title)
        assertEquals("p2p", load.mode)
        assertEquals("http://127.0.0.1:8175/stream/1", load.streamUrl)
        assertEquals(42_000L, load.startPositionMs)
        assertNull(load.positionMs)

        val seek = TvCommand.from(
            JSONObject()
                .put("seq", 13L)
                .put("action", "seek")
                .put("positionMs", 95_000L),
        )
        assertEquals("PearTube Cast", seek.title)
        assertEquals(95_000L, seek.positionMs)
        assertNull(seek.streamUrl)

        val audio = TvCommand.from(
            JSONObject()
                .put("seq", 14L)
                .put("action", "selectAudio")
                .put("stream", 2),
        )
        assertEquals(2, audio.stream)
    }
}
