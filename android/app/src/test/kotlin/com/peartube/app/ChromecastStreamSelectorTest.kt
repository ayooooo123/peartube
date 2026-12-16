package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChromecastStreamSelectorTest {
    private val legacy2ndGen = ChromecastProfile(
        id = "chromecast-legacy",
        label = "Chromecast (H.264/AAC 1080p)",
        maxHeight = 1080,
        hls = false,
        containers = listOf("mp4"),
        video = listOf("h264"),
        audio = listOf("aac"),
    )

    private val modern4k = ChromecastProfile(
        id = "chromecast-ultra",
        label = "Chromecast Ultra / Google TV",
        maxHeight = 2160,
        hls = true,
        containers = listOf("mp4", "webm", "mkv"),
        video = listOf("h264", "hevc", "vp9", "av1"),
        audio = listOf("aac", "opus", "ac3", "eac3"),
    )

    @Test
    fun legacyChromecastRejects4kHevcMkvAtmosAndPicks1080pH264AacMp4() {
        val candidates = listOf(
            ExternalCandidate(
                id = "c4k",
                title = "Movie.2026.2160p.AMZN.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265.mp4",
                filename = "Movie.2026.2160p.AMZN.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265.mp4",
                resolution = "2160p",
                codec = "HEVC",
                audio = "Atmos",
                hdr = "DV",
                seeders = 3000,
            ),
            ExternalCandidate(
                id = "c1080mkv",
                title = "Movie.2026.1080p.WEB-DL.H264.DDP5.1.mkv",
                filename = "Movie.2026.1080p.WEB-DL.H264.DDP5.1.mkv",
                resolution = "1080p",
                codec = "H264",
                audio = "DDP5.1",
                seeders = 2000,
            ),
            ExternalCandidate(
                id = "c1080x265",
                title = "Movie.2026.1080p.WEBRip.10Bit.x265.AAC.mp4",
                filename = "Movie.2026.1080p.WEBRip.10Bit.x265.AAC.mp4",
                resolution = "1080p",
                codec = "x265",
                audio = "AAC",
                seeders = 1500,
            ),
            ExternalCandidate(
                id = "c720mp4",
                title = "Movie.2026.720p.WEBRip.x264.AAC-[YTS].mp4",
                filename = "Movie.2026.720p.WEBRip.x264.AAC-[YTS].mp4",
                resolution = "720p",
                codec = "x264",
                audio = "AAC",
                seeders = 400,
            ),
            ExternalCandidate(
                id = "c1080mp4",
                title = "Movie.2026.1080p.WEBRip.x264.AAC5.1-[YTS].mp4",
                filename = "Movie.2026.1080p.WEBRip.x264.AAC5.1-[YTS].mp4",
                resolution = "1080p",
                codec = "x264",
                audio = "",
                seeders = 500,
            ),
            ExternalCandidate(
                id = "c720cam",
                title = "Movie.2026.camrip.720p.mp4",
                filename = "Movie.2026.camrip.720p.mp4",
                resolution = "720p",
                seeders = 900,
            ),
        )

        val ranked = ChromecastStreamSelector.rankCandidatesForChromecast(candidates, legacy2ndGen)
        assertEquals(listOf("c1080mp4", "c720mp4", "c720cam"), ranked.map { it.id })
        assertFalse(ChromecastStreamSelector.evaluateCandidate(candidates[0], legacy2ndGen).compatible)
        assertFalse(ChromecastStreamSelector.evaluateCandidate(candidates[1], legacy2ndGen).compatible)
        assertFalse(ChromecastStreamSelector.evaluateCandidate(candidates[2], legacy2ndGen).compatible)
        assertTrue(ChromecastStreamSelector.evaluateCandidate(candidates[4], legacy2ndGen).compatible)
    }

    @Test
    fun modern4kChromecastAllows2160pHevcAndPrefersCached() {
        val candidates = listOf(
            ExternalCandidate(
                id = "c1080",
                title = "Movie.2026.1080p.x264.AAC.mp4",
                filename = "Movie.2026.1080p.x264.AAC.mp4",
                resolution = "1080p",
                codec = "x264",
                audio = "AAC",
                seeders = 500,
            ),
            ExternalCandidate(
                id = "c4k_cached",
                title = "Movie.2026.2160p.WEB-DL.HEVC.EAC3.mp4",
                filename = "Movie.2026.2160p.WEB-DL.HEVC.EAC3.mp4",
                resolution = "2160p",
                codec = "HEVC",
                audio = "EAC3",
                cached = true,
                providerType = "torbox",
                seeders = 100,
            ),
        )

        val ranked = ChromecastStreamSelector.rankCandidatesForChromecast(candidates, modern4k)
        assertEquals(2, ranked.size)
        assertTrue(ranked.any { it.id == "c4k_cached" })
    }

    @Test
    fun watchQualitySelectorPicksMuxedMp4OverWebmAndMpegtsForLegacyChromecast() {
        val qualities = listOf(
            VideoQualityOption(id = "2160p", height = 2160, codec = "vp9/opus webm", streamUrl = "/v1/discover/stream/4k"),
            VideoQualityOption(id = "1080p", height = 1080, codec = "vp9/opus webm", streamUrl = "/v1/discover/stream/1080w"),
            VideoQualityOption(id = "1080p_ts", height = 1080, codec = "mpegts", streamUrl = "/v1/discover/stream/1080ts"),
            VideoQualityOption(id = "720p_mp4", height = 720, codec = "h264/aac mp4", streamUrl = "/v1/discover/stream/720m", directUrl = "https://cdn.example.com/720.mp4"),
            VideoQualityOption(id = "360p_mp4", height = 360, codec = "h264/aac mp4", streamUrl = "/v1/discover/stream/360m"),
        )
        val picked = ChromecastStreamSelector.selectWatchQualityForChromecast(qualities, legacy2ndGen)
        assertNotNull(picked)
        assertEquals("720p_mp4", picked?.id)
    }

    @Test
    fun buildChromecastFormatsJsonMapsRumbleMpegtsToTsH264AacHls() {
        val qualities = listOf(
            VideoQualityOption(
                id = "1080p",
                height = 1080,
                codec = "mpegts",
                streamUrl = "/v1/discover/stream/aaa",
                directUrl = "https://cdn.rumble.example/chunklist.m3u8",
            ),
        )
        val pickedLegacy = ChromecastStreamSelector.selectWatchQualityForChromecast(qualities, legacy2ndGen)
        assertEquals(null, pickedLegacy)
        val picked4k = ChromecastStreamSelector.selectWatchQualityForChromecast(qualities, modern4k)
        assertNotNull(picked4k)
        assertEquals("1080p", picked4k?.id)

        val fmts = ChromecastStreamSelector.buildChromecastFormatsJson(qualities) { "http://127.0.0.1:8174$it" }
        assertEquals(1, fmts.length())
        val obj = fmts.getJSONObject(0)
        assertEquals("https://cdn.rumble.example/chunklist.m3u8", obj.getString("url"))
        assertEquals("ts", obj.getString("container"))
        assertEquals("h264", obj.getString("vcodec"))
        assertEquals("aac", obj.getString("acodec"))
        assertTrue(obj.getBoolean("hls"))
    }

    @Test
    fun buildChromecastFormatsJsonNormalizesAbsoluteLoopbackRelayUrls() {
        val qualities = listOf(
            VideoQualityOption(
                id = "720p",
                height = 720,
                codec = "mp4",
                streamUrl = "http://127.0.0.1:8174/v1/discover/stream/aaa?t=1",
                directUrl = "http://127.0.0.1:8174/v1/external/stream/bbb",
            ),
        )
        val fmts = ChromecastStreamSelector.buildChromecastFormatsJson(qualities) { it }
        assertEquals(1, fmts.length())
        val obj = fmts.getJSONObject(0)
        assertEquals("/v1/discover/stream/aaa?t=1", obj.getString("url"))
        assertFalse(obj.has("directUrl"))
        assertEquals(
            "/v1/external/stream/abc",
            ByName.call(ChromecastStreamSelector, "normalizeLocalRelayUrl", "http://[::1]:8174/v1/external/stream/abc"),
        )
    }

    // Loaded by name: CI proof runs this file against the base revision, where only an assertion failure proves the bug.
    private object ByName {
        fun call(target: Any, name: String, vararg args: Any?): Any? {
            val method = target.javaClass.declaredMethods.firstOrNull {
                !it.isSynthetic && it.parameterCount == args.size && (it.name == name || it.name.startsWith("$name$"))
            }
            assertNotNull("${target.javaClass.simpleName}.$name exists", method)
            method!!.isAccessible = true
            return try {
                method.invoke(target, *args)
            } catch (e: java.lang.reflect.InvocationTargetException) {
                throw e.targetException
            }
        }
    }
}
