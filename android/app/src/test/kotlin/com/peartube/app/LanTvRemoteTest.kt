package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread

class LanTvRemoteTest {
    /**
     * Looked up by name: CI proof runs this file against the base revision too, where the function is missing,
     * and only an assertion failure there proves the regression.
     */
    private fun withFound(devices: List<LanTvCastDevice>, found: LanTvCastDevice, answered: Boolean): List<LanTvCastDevice> {
        val method = runCatching {
            LanTvRemoteLogic::class.java.getMethod(
                "withFound",
                List::class.java,
                LanTvCastDevice::class.java,
                Boolean::class.javaPrimitiveType,
            )
        }.getOrNull()
        assertNotNull("a TV's record keeps its address until its new one answers", method)
        @Suppress("UNCHECKED_CAST")
        return method!!.invoke(LanTvRemoteLogic, devices, found, answered) as List<LanTvCastDevice>
    }

    @Test
    fun aKilledTvsCachedRecordDoesNotReplaceTheTvThatAnswers() {
        val live = LanTvCastDevice(id = "tv-pi", name = "PearTube TV · Pi 4", host = "10.0.10.129", port = 44963, platform = "androidtv")
        val stale = live.copy(port = 46101)
        val other = live.copy(id = "tv-den", port = 40000)

        // The live record resolved first and answered; the killed process's record resolves later and refuses.
        var list = withFound(emptyList(), live, answered = false)
        list = withFound(list, live, answered = true)
        list = withFound(list, stale, answered = false)
        assertEquals(listOf(live), list)

        // The stale record resolved first; the live one replaces it once it answers.
        list = withFound(emptyList(), stale, answered = false)
        assertEquals(listOf(stale), list)
        list = withFound(list, live, answered = false)
        assertEquals(listOf(stale), list)
        list = withFound(list, live, answered = true)
        assertEquals(listOf(live), list)

        // Another TV is listed as soon as it is found.
        assertEquals(listOf(live, other), withFound(list, other, answered = false))
    }

    @Test
    fun parsesRichRemoteSessionWithVideoTracksAndNavigationState() {
        val dev = LanTvCastDevice(
            id = "tv-living-room",
            name = "PearTube TV · Google TV Streamer",
            host = "192.168.8.37",
            port = 51234,
            platform = "androidtv",
        )
        val stateJson = JSONObject()
            .put("status", "playing")
            .put("playing", true)
            .put("buffering", false)
            .put("positionMs", 45_000L)
            .put("durationMs", 3_600_000L)
            .put("mediaKind", "video")
            .put("playbackKind", "external")
            .put("currentTab", "discover")
            .put("canGoBack", true)
            .put("hasActiveVideo", true)
            .put("hasActiveMusic", false)
            .put("volume", 0.65)
            .put("muted", false)
            .put("audio", 1)
            .put("subtitleTrack", 2)
            .put("tabs", JSONArray().put("home").put("library").put("discover").put("search"))
            .put("capabilities", JSONArray().put("dpad").put("volume").put("tabs").put("search"))
            .put(
                "entry",
                JSONObject()
                    .put("title", "Dune: Part Two")
                    .put("subtitle", "4K HDR"),
            )
            .put(
                "tracks",
                JSONArray()
                    .put(JSONObject().put("stream", 1).put("kind", "audio").put("codec", "eac3").put("language", "en").put("title", "English 5.1"))
                    .put(JSONObject().put("stream", 2).put("kind", "subtitle").put("codec", "srt").put("language", "en").put("title", "English")),
            )

        val session = LanTvCastClient.parseSession(dev, stateJson)
        assertTrue(session.hasMedia)
        assertTrue(session.playing)
        assertTrue(session.supportsVolume)
        assertTrue(session.supportsDpad)
        assertEquals("Android TV", dev.platformLabel)
        assertEquals("Dune: Part Two", session.title)
        assertEquals("4K HDR", session.subtitle)
        assertEquals("discover", session.currentTab)
        assertEquals(listOf("home", "library", "discover", "search"), session.tabs)
        assertEquals(2, session.tracks.size)
        assertEquals(1, session.audioTrack)
        assertEquals(2, session.subtitleTrack)
    }

    @Test
    fun buildsNavigationSearchAndTrackCommandPayloads() {
        val searchCmd = LanTvCastClient.buildCommandJson(action = "search", query = "interstellar")
        assertEquals("search", searchCmd.getString("action"))
        assertEquals("interstellar", searchCmd.getString("query"))
        assertFalse(searchCmd.has("positionMs"))

        val tabCmd = LanTvCastClient.buildCommandJson(action = "tab", value = "library")
        assertEquals("tab", tabCmd.getString("action"))
        assertEquals("library", tabCmd.getString("value"))

        val subCmd = LanTvCastClient.buildCommandJson(action = "selectSubtitle", stream = 2)
        assertEquals("selectSubtitle", subCmd.getString("action"))
        assertEquals(2, subCmd.getInt("stream"))
    }

    @Test
    fun deduplicatesAndroidTvFoundOnBothCastAndLanRemote() {
        val p2pReceiver = CastReceiver(
            id = "rec-abc-123",
            name = "PearTube TV · Google TV Streamer",
            paired = true,
            online = true,
            auth = "open",
            current = true,
        )
        val lanAndroidTv = LanTvCastDevice(
            id = "rec-abc-123",
            name = "PearTube TV · Google TV Streamer",
            host = "192.168.8.37",
            port = 55000,
            platform = "androidtv",
        )
        val lanAppleTv = LanTvCastDevice(
            id = "apple-tv-1",
            name = "Living Room Apple TV",
            host = "192.168.8.40",
            port = 55001,
            platform = "tvos",
        )

        val matched = LanTvRemoteLogic.findMatchingLanDevice(p2pReceiver, listOf(lanAndroidTv, lanAppleTv))
        assertNotNull(matched)
        assertEquals("rec-abc-123", matched?.id)

        val unmatched = LanTvRemoteLogic.unmatchedLanDevices(listOf(p2pReceiver), listOf(lanAndroidTv, lanAppleTv))
        assertEquals(1, unmatched.size)
        assertEquals("apple-tv-1", unmatched.first().id)

        val noMatch = LanTvRemoteLogic.findMatchingLanDevice(
            p2pReceiver.copy(id = "other", name = "Bedroom TV"),
            listOf(lanAppleTv),
        )
        assertNull(noMatch)

        val p2pSession = CastSession(
            receiverId = "rec-abc-123",
            receiverName = "PearTube TV · Google TV Streamer",
            state = CastPlaybackState(status = "playing", playing = true),
        )
        assertTrue(LanTvRemoteLogic.isSameTv(p2pSession, LanTvCastSession(device = lanAndroidTv)))
        assertFalse(LanTvRemoteLogic.isSameTv(p2pSession, LanTvCastSession(device = lanAppleTv)))
        assertFalse(LanTvRemoteLogic.isSameTv(null, LanTvCastSession(device = lanAndroidTv)))
    }

    @Test
    fun enforcesPrivateLanHostsAndCompletesRawSocketHttpRoundtrip() {
        assertTrue(LanTvCastClient.isPrivateLanHost("192.168.8.37"))
        assertTrue(LanTvCastClient.isPrivateLanHost("10.0.0.12"))
        assertTrue(LanTvCastClient.isPrivateLanHost("172.16.4.2"))
        assertTrue(LanTvCastClient.isPrivateLanHost("127.0.0.1"))
        assertTrue(LanTvCastClient.isPrivateLanHost("living-room.local"))
        assertTrue(LanTvCastClient.isPrivateLanHost("fd96:174e:f8af:4996::1"))
        assertFalse(LanTvCastClient.isPrivateLanHost("8.8.8.8"))
        assertFalse(LanTvCastClient.isPrivateLanHost("1.1.1.1"))
        assertFalse(LanTvCastClient.isPrivateLanHost(""))

        ServerSocket(0, 4, InetAddress.getByName("127.0.0.1")).use { server ->
            val port = server.localPort
            val worker = thread {
                server.accept().use { client ->
                    val buf = ByteArray(4096)
                    client.getInputStream().read(buf)
                    val body = """{"deviceId":"tv1","name":"Test TV","platform":"androidtv","state":{"status":"playing","playing":true,"mediaKind":"video","positionMs":12000,"durationMs":60000,"entry":{"title":"Tulsa King"}}}"""
                    val bodyBytes = body.toByteArray(Charsets.UTF_8)
                    val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bodyBytes.size}\r\nConnection: close\r\n\r\n" + body
                    client.getOutputStream().write(resp.toByteArray(Charsets.UTF_8))
                    client.getOutputStream().flush()
                }
            }
            val dev = LanTvCastDevice(id = "tv1", name = "Test TV", host = "127.0.0.1", port = port, platform = "androidtv")
            val res = LanTvCastClient.lanHttpRequest(dev, "GET", "/cast/state", null)
            worker.join(3_000)
            assertTrue(res.isSuccess)
            val parsed = LanTvCastClient.parseSession(dev, res.getOrNull()?.optJSONObject("state"))
            assertTrue(parsed.hasMedia)
            assertTrue(parsed.playing)
            assertEquals("Tulsa King", parsed.title)
            assertEquals(12_000L, parsed.positionMs)
        }
    }
}
