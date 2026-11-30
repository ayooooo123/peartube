package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalStreamingApiTest {
    @Test
    fun torrentConfigParsesDefaultsClampsAndRoundTripsAllEightFields() {
        val defaults = ExternalTorrentConfig.from(null)
        assertTrue(defaults.enabled)
        assertEquals("", defaults.engineUrl)
        assertEquals(512, defaults.cacheMaxMb)
        assertEquals(64, defaults.maxConnections)
        assertFalse(defaults.seedingEnabled)
        assertEquals(0, defaults.maxUploadKbps)
        assertEquals(1.0, defaults.seedRatioLimit, 0.0001)
        assertTrue(defaults.dhtEnabled)

        val unclamped = ExternalTorrentConfig(
            enabled = true,
            engineUrl = "  http://127.0.0.1:8090  ",
            cacheMaxMb = 16,
            maxConnections = 999,
            seedingEnabled = true,
            maxUploadKbps = -50,
            seedRatioLimit = 250.0,
            dhtEnabled = false,
        )
        val patch = unclamped.toPatchJson()
        assertEquals(true, patch.getBoolean("enabled"))
        assertEquals("http://127.0.0.1:8090", patch.getString("engineUrl"))
        assertEquals(64, patch.getInt("cacheMaxMb"))
        assertEquals(256, patch.getInt("maxConnections"))
        assertEquals(true, patch.getBoolean("seedingEnabled"))
        assertEquals(0, patch.getInt("maxUploadKbps"))
        assertEquals(100.0, patch.getDouble("seedRatioLimit"), 0.0001)
        assertEquals(false, patch.getBoolean("dhtEnabled"))

        val parsed = ExternalTorrentConfig.from(patch)
        assertEquals(64, parsed.cacheMaxMb)
        assertEquals(256, parsed.maxConnections)
        assertTrue(parsed.seedingEnabled)
        assertEquals(0, parsed.maxUploadKbps)
        assertEquals(100.0, parsed.seedRatioLimit, 0.0001)
        assertFalse(parsed.dhtEnabled)
    }

    @Test
    fun capabilitiesAvoidNeedsEngineDefaultAndParseEmbeddedStatusAndShareMagnetIndex() {
        val emptyCap = ExternalTorrentCapability()
        assertFalse(emptyCap.available)
        assertEquals("", emptyCap.mode)

        val enabledBlankMode = ExternalTorrentCapability.from(JSONObject().put("enabled", true).put("available", true))
        assertEquals("embedded", enabledBlankMode.mode)

        val disabledBlankMode = ExternalTorrentCapability.from(JSONObject().put("enabled", false))
        assertEquals("disabled", disabledBlankMode.mode)

        val rawCfg = JSONObject()
            .put("version", 1)
            .put("shareMagnetIndex", false)
            .put(
                "torrent",
                JSONObject()
                    .put("enabled", true)
                    .put("cacheMaxMb", 1024)
                    .put("maxConnections", 96)
                    .put("seedingEnabled", true)
                    .put("maxUploadKbps", 2500)
                    .put("seedRatioLimit", 2.5)
                    .put("dhtEnabled", true),
            )
            .put(
                "capabilities",
                JSONObject()
                    .put("debridCount", 0)
                    .put("indexerCount", 2)
                    .put("usenetReady", false)
                    .put("torrentAvailable", true)
                    .put("torrentMode", "embedded")
                    .put("p2pMagnetIndex", true)
                    .put("ready", true)
                    .put(
                        "torrent",
                        JSONObject()
                            .put("available", true)
                            .put("mode", "embedded")
                            .put("enabled", true)
                            .put("activeTorrents", 3)
                            .put("cacheBytes", 104_857_600L)
                            .put("cacheMaxBytes", 1_073_741_824L)
                            .put("seedingEnabled", true),
                    ),
            )

        val cfg = ExternalStreamingConfig.from(rawCfg)
        assertFalse(cfg.shareMagnetIndex)
        assertEquals(1024, cfg.torrent.cacheMaxMb)
        assertEquals(96, cfg.torrent.maxConnections)
        assertTrue(cfg.torrent.seedingEnabled)
        assertEquals(2500, cfg.torrent.maxUploadKbps)
        assertEquals(2.5, cfg.torrent.seedRatioLimit, 0.0001)
        assertTrue(cfg.capabilities.torrentAvailable)
        assertEquals("embedded", cfg.capabilities.torrentMode)
        assertTrue(cfg.capabilities.p2pMagnetIndex)
        assertEquals(3, cfg.capabilities.torrent.activeTorrents)
        assertEquals(104_857_600L, cfg.capabilities.torrent.cacheBytes)
        assertEquals(1_073_741_824L, cfg.capabilities.torrent.cacheMaxBytes)
        assertTrue(cfg.capabilities.torrent.seedingEnabled)
    }

    @Test
    fun searchResultParsesP2pMagnetsCountsWarningsAndPearTubeHitsFallback() {
        val json = JSONObject()
            .put("query", "Breaking Bad S01E01")
            .put("id", "imdb:tt0903747:s01e01")
            .put("imdbId", "tt0903747")
            .put("type", "series")
            .put("season", 1)
            .put("episode", 1)
            .put("homeRelayConfigured", true)
            .put(
                "peartubeHits",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("key", "lib-key-1")
                            .put("id", "imdb:tt0903747:s01e01")
                            .put("title", "Breaking Bad S01E01")
                            .put("size", 2_000_000_000L)
                            .put("streamUrl", "/v1/blob/lib-key-1")
                            .put("sourceKind", "peartube-library"),
                    )
                    .put(
                        JSONObject()
                            .put("key", "glob-key-1")
                            .put("id", "imdb:tt0903747:s01e01")
                            .put("title", "Breaking Bad S01E01 1080p")
                            .put("size", 1_500_000_000L)
                            .put("relays", 4)
                            .put("magnetUrl", "peartube://watch/abc")
                            .put("sourceKind", "peartube-global"),
                    ),
            )
            .put(
                "candidates",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", "cand-p2p")
                            .put("title", "Breaking.Bad.S01E01.1080p.BluRay.mkv")
                            .put("kind", "magnet")
                            .put("infoHash", "0123456789abcdef0123456789abcdef01234567")
                            .put("fileIdx", 0)
                            .put("sizeBytes", 3_200_000_000L)
                            .put("seeders", 42)
                            .put("relays", 3)
                            .put("sourceKind", "p2p-magnet")
                            .put("providerType", "torrent")
                            .put("playable", true)
                            .put("cached", true)
                            .put("cachedProviders", JSONArray().put("realdebrid"))
                            .put("indexers", JSONArray().put("PearTube P2P"))
                            .put("trackers", JSONArray().put("udp://tracker.opentrackr.org:1337/announce"))
                            .put("resolution", "1080p")
                            .put("quality", "1080p BluRay"),
                    )
                    .put(
                        JSONObject()
                            .put("id", "cand-neg")
                            .put("title", "Breaking.Bad.S01E02.720p.mkv")
                            .put("fileIdx", -1)
                            .put("sourceKind", "external-indexer")
                            .put("providerType", "torrent")
                            .put("rejected", true)
                            .put("rejectedReason", "Episode mismatch"),
                    ),
            )
            .put(
                "counts",
                JSONObject()
                    .put("peartube", 2)
                    .put("p2pMagnets", 1)
                    .put("externalIndexers", 1),
            )
            .put("warnings", JSONArray().put("Torrentio: timed out"))

        val res = ExternalSearchResult.from(json, "http://127.0.0.1:8174")
        assertEquals("Breaking Bad S01E01", res.query)
        assertEquals(1, res.peartube.library.size)
        assertEquals("http://127.0.0.1:8174/v1/blob/lib-key-1", res.peartube.library[0].streamUrl)
        assertEquals(1, res.peartube.global.size)
        assertEquals("glob-key-1", res.peartube.global[0].key)
        assertEquals(4, res.peartube.global[0].relays)
        assertEquals(2, res.counts.peartube)
        assertEquals(1, res.counts.p2pMagnets)
        assertEquals(1, res.counts.externalIndexers)
        assertEquals(listOf("Torrentio: timed out"), res.warnings)

        val p2pCand = res.candidates[0]
        assertTrue(p2pCand.isP2pMagnet)
        assertEquals(0, p2pCand.fileIdx)
        assertEquals(3, p2pCand.relays)
        assertEquals("p2p-magnet", p2pCand.sourceKind)
        assertEquals("torrent", p2pCand.providerType)
        assertTrue(p2pCand.playable)
        assertEquals(listOf("realdebrid"), p2pCand.cachedProviders)
        assertEquals(listOf("realdebrid"), p2pCand.cachedBy)
        assertEquals(1, p2pCand.trackers.size)
        assertEquals("1080p", p2pCand.resolution)
        assertEquals("1080p BluRay", p2pCand.quality)

        val negCand = res.candidates[1]
        assertNull(negCand.fileIdx)
        assertFalse(negCand.isP2pMagnet)
        assertFalse(negCand.playable)
    }

    @Test
    fun playResultCrossFallsBackModeKindTokenStreamTokenAndCanSave() {
        val streamShape = JSONObject()
            .put("kind", "stream")
            .put("streamUrl", "/v1/external/stream/st-77")
            .put("streamToken", "st-77")
            .put("provider", "bittorrent")
            .put("cached", false)
            .put("canSave", true)

        val streamPlay = ExternalPlayResult.from(streamShape, "http://127.0.0.1:8174")
        assertTrue(streamPlay.isExternal)
        assertFalse(streamPlay.isPearTube)
        assertEquals("stream", streamPlay.kind)
        assertEquals("st-77", streamPlay.token)
        assertEquals("st-77", streamPlay.streamToken)
        assertTrue(streamPlay.canSave)
        assertTrue(streamPlay.canSaveToPearTube)
        assertFalse(streamPlay.cached)
        assertEquals("http://127.0.0.1:8174/v1/external/stream/st-77", streamPlay.streamUrl)

        val ptShape = JSONObject()
            .put("kind", "peartube")
            .put(
                "entry",
                JSONObject()
                    .put("key", "vid-1")
                    .put("title", "Dune")
                    .put("streamUrl", "/v1/blob/vid-1"),
            )
        val ptPlay = ExternalPlayResult.from(ptShape, "http://127.0.0.1:8174")
        assertTrue(ptPlay.isPearTube)
        assertFalse(ptPlay.isExternal)
        assertEquals("peartube", ptPlay.mode)
        assertEquals("http://127.0.0.1:8174/v1/blob/vid-1", ptPlay.streamUrl)
    }
}
