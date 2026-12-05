package com.peartube.receiver

import com.peartube.app.CatalogBrowseResult
import com.peartube.app.CatalogTitleDetail
import com.peartube.app.DebridProviderType
import com.peartube.app.ExternalDebridConfig
import com.peartube.app.ExternalHomeRelayConfig
import com.peartube.app.ExternalImageCache
import com.peartube.app.ExternalIndexerConfig
import com.peartube.app.ExternalPlayResult
import com.peartube.app.ExternalSaveResult
import com.peartube.app.ExternalSearchResult
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.ExternalTorrentCapability
import com.peartube.app.ExternalTorrentConfig
import com.peartube.app.ExternalUsenetServerConfig
import com.peartube.app.IndexerProviderType
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvExternalStreamingTest {
    @Test
    fun parsesExternalConfigAndPreservesKeepSecretSentinel() {
        val raw = JSONObject()
            .put("version", 1)
            .put("allowExternalOverClearnet", true)
            .put(
                "debrid",
                JSONArray().put(
                    JSONObject()
                        .put("id", "deb-1")
                        .put("type", "realdebrid")
                        .put("name", "RD Main")
                        .put("enabled", true)
                        .put("hasApiKey", true)
                        .put("apiKeyPreview", "••••1234"),
                ),
            )
            .put(
                "indexers",
                JSONArray().put(
                    JSONObject()
                        .put("id", "idx-1")
                        .put("type", "stremio")
                        .put("name", "Torrentio")
                        .put("url", "https://torrentio.strem.fun/manifest.json")
                        .put("hasApiKey", false),
                ),
            )
            .put(
                "homeRelay",
                JSONObject()
                    .put("enabled", true)
                    .put("url", "https://relay.local:8443")
                    .put("hasApiToken", true),
            )
            .put(
                "capabilities",
                JSONObject()
                    .put("debridCount", 1)
                    .put("indexerCount", 1)
                    .put("homeRelayConfigured", true)
                    .put("ready", true),
            )

        val cfg = ExternalStreamingConfig.from(raw)
        assertTrue(cfg.allowExternalOverClearnet)
        assertEquals(1, cfg.debrid.size)
        assertEquals("RD Main", cfg.debrid[0].displayName)
        assertTrue(cfg.capabilities.ready)
        assertTrue(cfg.capabilities.homeRelayConfigured)

        // Existing secret preserved with __KEEP__ when omitted on update
        val debridPatch = ExternalDebridConfig(
            id = "deb-1",
            type = "realdebrid",
            name = "RD Main",
            hasApiKey = true,
        ).toPatchJson()
        assertEquals("__KEEP__", debridPatch.getString("apiKey"))

        // Explicit new token overrides __KEEP__
        val relayPatch = ExternalHomeRelayConfig(
            enabled = true,
            url = "https://relay.local:8443",
            hasApiToken = true,
        ).toPatchJson(apiToken = "new-secret-token")
        assertEquals("new-secret-token", relayPatch.getString("apiToken"))

        // clearKey emits clearKey=true
        val clearedIdx = ExternalIndexerConfig(
            id = "idx-1",
            type = "torznab",
            url = "http://127.0.0.1:9696/api",
            hasApiKey = true,
        ).toPatchJson(clearKey = true)
        assertTrue(clearedIdx.getBoolean("clearKey"))
        assertFalse(clearedIdx.has("apiKey"))
    }

    @Test
    fun resolvesExternalPlayAndCatalogLoopbackUrls() {
        val baseUrl = "http://127.0.0.1:18174"
        val playJson = JSONObject()
            .put("mode", "external")
            .put("streamUrl", "/v1/external/stream/tok-99")
            .put("token", "tok-99")
            .put("filename", "Dune.2021.2160p.mkv")
            .put("sizeBytes", 12_000_000_000L)
            .put("provider", "realdebrid")
            .put("canSaveToPearTube", true)
            .put("homeRelayConfigured", true)

        val playRes = ExternalPlayResult.from(playJson, baseUrl)
        assertTrue(playRes.isExternal)
        assertFalse(playRes.isPearTube)
        assertEquals("http://127.0.0.1:18174/v1/external/stream/tok-99", playRes.streamUrl)
        assertTrue(playRes.canSaveToPearTube)
        assertTrue(playRes.homeRelayConfigured)

        val browseJson = JSONObject()
            .put(
                "items",
                JSONArray().put(
                    JSONObject()
                        .put("imdbId", "tt1160419")
                        .put("type", "movie")
                        .put("title", "Dune")
                        .put("year", 2021)
                        .put("poster", "/v1/poster/tt1160419")
                        .put("backdrop", "/v1/backdrop/tt1160419")
                        .put("inLibrary", true),
                ),
            )
        val browse = CatalogBrowseResult.from(browseJson, baseUrl)
        assertEquals(1, browse.items.size)
        assertEquals("http://127.0.0.1:18174/v1/poster/tt1160419", browse.items[0].poster)
        assertTrue(browse.items[0].inLibrary)

        val detailJson = JSONObject()
            .put("imdbId", "tt0903747")
            .put("type", "series")
            .put("title", "Breaking Bad")
            .put(
                "episodes",
                JSONArray().put(
                    JSONObject()
                        .put("id", "imdb:tt0903747:s01e01")
                        .put("season", 1)
                        .put("episode", 1)
                        .put("title", "Pilot")
                        .put("thumbnail", "/v1/poster/tt0903747"),
                ),
            )
        val detail = CatalogTitleDetail.from(detailJson, baseUrl)
        assertTrue(detail.isSeries)
        assertEquals(1, detail.episodes.size)
        assertEquals("S01E01", detail.episodes[0].codeLabel)

        val saveJson = JSONObject()
            .put("target", "relay")
            .put("id", "imdb:tt1160419")
            .put("title", "Dune")
            .put("job", JSONObject().put("jobId", "job-1").put("status", "queued"))
        val saveRes = ExternalSaveResult.from(saveJson)
        assertEquals("relay", saveRes.target)
        assertNotNull(saveRes.job)
        assertEquals("job-1", saveRes.job?.jobId)
    }

    @Test
    fun imageCachePolicyRespectsFailClosedAndAllowlist() {
        val posterUrl = TvImageCache.resolvePosterUrl(
            rawUrl = "/v1/poster/tt1160419",
            imdbOrId = "tt1160419",
            apiUrl = "http://127.0.0.1:8174",
            failClosed = true,
        )
        assertEquals("http://127.0.0.1:8174/v1/poster/tt1160419", posterUrl)
        assertTrue(ExternalImageCache.isLoopbackUrl(posterUrl))
        assertTrue(ExternalImageCache.isAllowedUrl(posterUrl))

        // Under failClosed without an apiUrl, clearnet poster fallback is blocked
        assertEquals(
            "",
            TvImageCache.resolvePosterUrl(
                rawUrl = "https://images.metahub.space/poster/medium/tt1160419/img",
                imdbOrId = "tt1160419",
                apiUrl = null,
                failClosed = true,
            ),
        )
        // Without failClosed, allowlisted HTTPS artwork URLs are permitted, non-allowlisted HTTP URLs are rejected
        assertTrue(ExternalImageCache.isAllowedUrl("https://images.metahub.space/poster/medium/tt1160419/img"))
        assertFalse(ExternalImageCache.isAllowedUrl("http://images.metahub.space/poster/medium/tt1160419/img"))
        assertFalse(ExternalImageCache.isAllowedUrl("https://untrusted.example.com/poster.jpg"))
        assertEquals(
            "http://127.0.0.1:8174/v1/backdrop/tt1160419",
            TvImageCache.resolveBackdropUrl(
                rawUrl = null,
                imdbOrId = "tt1160419",
                apiUrl = "http://127.0.0.1:8174",
                failClosed = true,
            ),
        )
    }

    @Test
    fun catalogArtHashUrlsKeepTheHashAndGetTheTitleFallback() {
        val hash = "7".repeat(64)
        val base = "http://127.0.0.1:8174"
        // A catalog /v1/art/<hash> link alone would 404 when this device lacks the bytes; the title route falls back.
        for (failClosed in listOf(false, true)) {
            assertEquals(
                "$base/v1/poster/tt0133093?hash=$hash",
                TvImageCache.resolvePosterUrl("/v1/art/$hash", "tt0133093", base, failClosed),
            )
            assertEquals(
                "$base/v1/backdrop/tt0133093?hash=$hash",
                TvImageCache.resolveBackdropUrl("$base/v1/art/$hash", "imdb:tt0133093", base, failClosed),
            )
        }
        // Art without an IMDb title keeps its hash URL.
        assertEquals("$base/v1/art/$hash", TvImageCache.resolvePosterUrl("/v1/art/$hash", "mb:album-1", base, false))
    }

    @Test
    fun providerPatchAndTestBuildersMatchServerContractWithoutDoubleArrayOrKeepSentinel() {
        val existingIdx = listOf(
            ExternalIndexerConfig(
                id = "idx-1",
                type = "stremio",
                name = "Torrentio",
                url = "https://torrentio.strem.fun/manifest.json",
            ),
        )
        val indexerPatch = buildIndexerAddPatch(
            existing = existingIdx,
            type = IndexerProviderType.Torznab,
            name = "Prowlarr",
            url = "http://127.0.0.1:9696/1/api",
            apiKey = "torz-secret",
        )
        val indexersArr = indexerPatch.optJSONArray("indexers")
        assertNotNull(indexersArr)
        assertEquals(2, indexersArr?.length())
        assertEquals("stremio", indexersArr?.getJSONObject(0)?.getString("type"))
        assertEquals("torznab", indexersArr?.getJSONObject(1)?.getString("type"))
        assertEquals("torz-secret", indexersArr?.getJSONObject(1)?.getString("apiKey"))

        val debridPatch = buildDebridAddPatch(
            existing = emptyList(),
            type = DebridProviderType.RealDebrid,
            name = "RD",
            apiKey = "rd-key",
            baseUrl = "",
        )
        val debridArr = debridPatch.optJSONArray("debrid")
        assertEquals(1, debridArr?.length())
        assertEquals("realdebrid", debridArr?.getJSONObject(0)?.getString("type"))

        val nntpPatch = buildNntpAddPatch(
            existing = emptyList<ExternalUsenetServerConfig>(),
            host = "news.example.com",
            port = 563,
            tls = true,
            username = "user1",
            password = "pw1",
        )
        val serversArr = nntpPatch.getJSONObject("usenet").optJSONArray("servers")
        assertEquals(1, serversArr?.length())
        assertEquals("news.example.com", serversArr?.getJSONObject(0)?.getString("host"))

        // Test payloads must NEVER inject __KEEP__ when secret/token is blank
        val blankRelayTest = buildHomeRelayTestConfig(url = "https://relay.local:8443", apiToken = "")
        assertEquals("https://relay.local:8443", blankRelayTest.getString("url"))
        assertFalse(blankRelayTest.has("apiToken"))

        val explicitRelayTest = buildHomeRelayTestConfig(url = "https://relay.local:8443", apiToken = "tok-abc")
        assertEquals("tok-abc", explicitRelayTest.getString("apiToken"))

        val blankDebridTest = buildDebridTestConfig(type = "realdebrid", apiKey = "")
        assertFalse(blankDebridTest.has("apiKey"))

        val blankIndexerTest = buildIndexerTestConfig(type = "nyaa", url = "", apiKey = "")
        assertEquals("https://nyaa.si", blankIndexerTest.getString("url"))
        assertFalse(blankIndexerTest.has("apiKey"))

        // Verify exact test target kinds accepted by src/external/manager.js
        assertEquals("debrid", TV_TEST_KIND_DEBRID)
        assertEquals("indexer", TV_TEST_KIND_INDEXER)
        assertEquals("usenet", TV_TEST_KIND_USENET)
        assertEquals("torrent", TV_TEST_KIND_TORRENT)
        assertEquals("homeRelay", TV_TEST_KIND_HOME_RELAY)
    }

    @Test
    fun parsesEmbeddedTorrentAndP2pMagnetIndexContractsForTv() {
        val raw = JSONObject()
            .put("shareMagnetIndex", true)
            .put(
                "torrent",
                JSONObject()
                    .put("enabled", true)
                    .put("cacheMaxMb", 1024)
                    .put("maxConnections", 80)
                    .put("seedingEnabled", true)
                    .put("maxUploadKbps", 500)
                    .put("seedRatioLimit", 1.5)
                    .put("dhtEnabled", true),
            )
            .put(
                "capabilities",
                JSONObject()
                    .put("torrentAvailable", true)
                    .put("torrentMode", "embedded")
                    .put("p2pMagnetIndex", true)
                    .put(
                        "torrent",
                        JSONObject()
                            .put("available", true)
                            .put("mode", "embedded")
                            .put("enabled", true)
                            .put("activeTorrents", 1)
                            .put("cacheBytes", 4096L)
                            .put("cacheMaxBytes", 1_073_741_824L)
                            .put("seedingEnabled", true),
                    ),
            )
        val cfg = ExternalStreamingConfig.from(raw)
        assertTrue(cfg.shareMagnetIndex)
        assertTrue(cfg.capabilities.torrentAvailable)
        assertEquals("embedded", cfg.capabilities.torrentMode)
        assertTrue(cfg.capabilities.p2pMagnetIndex)
        assertEquals(1024, cfg.torrent.cacheMaxMb)
        assertEquals(80, cfg.torrent.maxConnections)
        assertTrue(cfg.torrent.seedingEnabled)

        val defaultCap = ExternalTorrentCapability()
        assertEquals("", defaultCap.mode)

        val torrentPatch = ExternalTorrentConfig(
            enabled = true,
            engineUrl = "",
            cacheMaxMb = 2048,
            seedingEnabled = true,
        ).toPatchJson()
        assertEquals(2048, torrentPatch.getInt("cacheMaxMb"))
        assertTrue(torrentPatch.getBoolean("seedingEnabled"))

        val testTorrentCfg = buildTorrentTestConfig(engineUrl = "", enabled = true)
        assertTrue(testTorrentCfg.getBoolean("enabled"))
        assertFalse(testTorrentCfg.has("engineUrl"))

        val search = ExternalSearchResult.from(
            JSONObject()
                .put("query", "Dune")
                .put(
                    "candidates",
                    JSONArray().put(
                        JSONObject()
                            .put("id", "c-1")
                            .put("title", "Dune.2021.1080p")
                            .put("fileIdx", 2)
                            .put("relays", 2)
                            .put("sourceKind", "p2p-magnet")
                            .put("cached", true)
                            .put("cachedProviders", JSONArray().put("torbox"))
                            .put("indexers", JSONArray().put("PearTube P2P")),
                    ),
                )
                .put("counts", JSONObject().put("peartube", 0).put("p2pMagnets", 1).put("externalIndexers", 0)),
            "http://127.0.0.1:8174",
        )
        assertEquals(1, search.counts.p2pMagnets)
        assertTrue(search.candidates[0].isP2pMagnet)
        assertEquals(2, search.candidates[0].fileIdx)
        assertEquals(2, search.candidates[0].relays)
        assertEquals(listOf("torbox"), search.candidates[0].cachedBy)
    }
}
