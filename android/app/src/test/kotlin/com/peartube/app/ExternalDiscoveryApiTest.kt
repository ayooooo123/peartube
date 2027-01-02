package com.peartube.app

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class ExternalDiscoveryApiTest {

    @After
    fun tearDown() {
        ExternalDiscoveryApi.clearnetRequestHook = null
        ExternalDiscoveryApi.configureLocalMeta(null, false)
        ExternalDiscoveryApi.clearAlbumArtMemoryCacheForTesting()
    }

    @Test
    fun extractsPrimaryArtistAndUpsizesArtwork() {
        assertEquals("Miles Davis", ExternalDiscoveryApi.extractPrimaryArtist("Miles Davis & John Coltrane"))
        assertEquals("Daft Punk", ExternalDiscoveryApi.extractPrimaryArtist("Daft Punk feat. Pharrell Williams"))
        assertEquals("Frank Ocean", ExternalDiscoveryApi.extractPrimaryArtist("Frank Ocean, André 3000"))
        assertEquals(
            "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/600x600bb.jpg",
            ExternalDiscoveryApi.upsizeArtworkUrl("http://is1-ssl.mzstatic.com/image/thumb/Music/v4/100x100bb.jpg"),
        )
        assertEquals("OK Computer", ExternalDiscoveryApi.stripAlbumEditionTags("OK Computer (Deluxe Edition) [Remastered]"))
        assertTrue(ExternalDiscoveryApi.isLikelyCompilationAlbum("Greatest Hits Vol. 1"))
        assertFalse(ExternalDiscoveryApi.isLikelyCompilationAlbum("In Rainbows"))
    }

    @Test
    fun parsesEngineMusicDiscoverAndCreatorSuggestionsWithLoopbackResolution() {
        val musicJson = JSONObject()
            .put("mood", "jazz")
            .put("query", "")
            .put(
                "artists",
                JSONArray().put(
                    JSONObject()
                        .put("browseId", "UCmiles")
                        .put("name", "Miles Davis")
                        .put("genre", "Jazz")
                        .put("artUrl", "/v1/art/${"a".repeat(64)}"),
                ),
            )
            .put(
                "songs",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", "itunes:101")
                            .put("videoId", "ylXk1LBvIqU")
                            .put("title", "So What")
                            .put("artist", "Miles Davis")
                            .put("album", "Kind of Blue")
                            .put("durationSecs", 562)
                            .put("artUrl", "https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.jpg")
                            .put("previewUrl", "https://audio-ssl.itunes.apple.com/preview1.m4a"),
                    )
                    .put(
                        JSONObject()
                            .put("id", "itunes:102")
                            .put("title", "Blue in Green")
                            .put("artist", "Miles Davis")
                            .put("album", "Kind of Blue")
                            .put("durationSecs", 337)
                            .put("artUrl", "https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.jpg"),
                    ),
            )
            .put(
                "albums",
                JSONArray().put(
                    JSONObject()
                        .put("browseId", "MPREb_kob")
                        .put("title", "Kind of Blue")
                        .put("artist", "Miles Davis")
                        .put("year", "1959")
                        .put("artUrl", "https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.jpg"),
                ),
            )
        val parsed = ExternalDiscoveryApi.parseEngineMusicDiscover(musicJson, "jazz", "", apiBaseUrl = "http://127.0.0.1:8174")
        assertEquals(1, parsed.artists.size)
        assertEquals("Miles Davis", parsed.artists[0].name)
        assertEquals("http://127.0.0.1:8174/v1/art/${"a".repeat(64)}", parsed.artists[0].artUrl)
        assertEquals(2, parsed.songs.size)
        assertEquals("So What", parsed.songs[0].title)
        assertEquals(562, parsed.songs[0].durationSecs)
        assertEquals(1, parsed.albums.size)
        assertEquals("Kind of Blue", parsed.albums[0].title)
        assertEquals("1959", parsed.albums[0].year)

        val creatorsJson = JSONObject().put(
            "results",
            JSONArray()
                .put(
                    JSONObject()
                        .put("id", "youtube:UC123")
                        .put("source", "youtube")
                        .put("name", "3Blue1Brown")
                        .put("handle", "@3blue1brown")
                        .put("subscribers", "6.5M subscribers")
                        .put("url", "https://www.youtube.com/@3blue1brown")
                        .put("avatarUrl", "/v1/discover/thumb/0123456789abcdef0123")
                        .put("verified", true),
                )
                .put(
                    JSONObject()
                        .put("id", "youtube:UC123")
                        .put("source", "youtube")
                        .put("name", "3Blue1Brown Duplicate")
                        .put("handle", "@3blue1brown")
                        .put("url", "https://www.youtube.com/@3blue1brown"),
                )
                .put(
                    JSONObject()
                        .put("id", "youtube:UC999")
                        .put("source", "youtube")
                        .put("name", "Veritasium")
                        .put("handle", "@veritasium")
                        .put("subtitle", "16M subscribers")
                        .put("url", "https://www.youtube.com/@veritasium")
                        .put("avatarUrl", "//yt3.ggpht.com/avatar"),
                ),
        )
        val creators = ExternalDiscoveryApi.parseEngineCreatorSuggestions(creatorsJson, apiBaseUrl = "http://127.0.0.1:8174")
        assertEquals(2, creators.size)
        assertEquals("3Blue1Brown", creators[0].name)
        assertEquals("@3blue1brown", creators[0].handle)
        assertEquals("6.5M subscribers", creators[0].subscribers)
        assertEquals("https://www.youtube.com/@3blue1brown", creators[0].url)
        assertEquals("http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123", creators[0].avatarUrl)
        assertTrue(creators[0].verified)
        assertEquals("Veritasium", creators[1].name)
        assertEquals("@veritasium", creators[1].handle)
        assertEquals("16M subscribers", creators[1].subscribers)
        assertEquals("https://yt3.ggpht.com/avatar", creators[1].avatarUrl)
    }

    @Test
    fun enforcesHttpsImageDomainAllowlist() {
        assertTrue(ExternalImageCache.isAllowedUrl("https://is1-ssl.mzstatic.com/image/thumb/a.jpg"))
        assertTrue(ExternalImageCache.isAllowedUrl("https://yt3.googleusercontent.com/abc"))
        assertTrue(ExternalImageCache.isAllowedUrl("https://i.ytimg.com/vi/abc/hqdefault.jpg"))
        assertFalse(ExternalImageCache.isAllowedUrl("http://is1-ssl.mzstatic.com/image/thumb/a.jpg"))
        assertFalse(ExternalImageCache.isAllowedUrl("https://evil.example.com/mzstatic.com/a.jpg"))
    }

    @Test
    fun buildsValidatedImdbPosterAndBackdropUrls() {
        assertEquals("tt0133093", extractImdbId("tt0133093"))
        assertEquals("tt0903747", extractImdbId("imdb:tt0903747:s01e02"))
        assertEquals(null, extractImdbId("clip:abc123"))
        assertEquals(null, extractImdbId("tt0133093/../../evil"))
        assertEquals(
            "https://images.metahub.space/poster/medium/tt0133093/img",
            imdbPosterUrl("imdb:tt0133093"),
        )
        assertEquals(
            "https://images.metahub.space/background/medium/tt0903747/img",
            imdbBackdropUrl("tt0903747"),
        )
        assertTrue(ExternalImageCache.isAllowedUrl("https://images.metahub.space/poster/medium/tt0133093/img"))
        assertTrue(ExternalImageCache.isAllowedUrl("https://archive.org/download/example/cover.jpg"))
    }

    @Test
    fun mapsEngineCatalogBrowseTitleMetaAndSearchImdbWithZeroClearnet() {
        val browseItems = listOf(
            CatalogBrowseItem(
                imdbId = "tt15239678",
                id = "imdb:tt15239678",
                type = "movie",
                title = "Dune: Part Two",
                year = 2024,
                rating = "8.5",
                runtime = "166 min",
                genres = listOf("Sci-Fi", "Adventure"),
                description = "Paul Atreides unites with Chani and the Fremen.",
                poster = "https://images.metahub.space/poster/medium/tt15239678/img",
                backdrop = "https://images.metahub.space/background/medium/tt15239678/img",
            ),
            CatalogBrowseItem(
                imdbId = "tt15239678",
                id = "imdb:tt15239678",
                type = "movie",
                title = "Duplicate Dune",
            ),
        )

        val items = ExternalDiscoveryApi.catalogBrowseItemsToCinema(browseItems, "movie")
        assertEquals(1, items.size)
        assertEquals("tt15239678", items[0].imdbId)
        assertEquals("Dune: Part Two", items[0].title)
        assertEquals("2024", items[0].year)
        assertEquals("8.5", items[0].rating)
        assertEquals("2h 46m", items[0].runtime)
        assertEquals(listOf("Sci-Fi", "Adventure"), items[0].genres)

        val detail = CatalogTitleDetail.from(
            JSONObject()
                .put("imdbId", "tt0903747")
                .put("type", "series")
                .put("title", "Breaking Bad")
                .put("year", 2008)
                .put("rating", "9.5")
                .put("runtime", "49 min")
                .put("genres", JSONArray().put("Crime").put("Drama"))
                .put("description", "A chemistry teacher diagnosed with cancer turns to cooking meth.")
                .put("cast", JSONArray().put("Bryan Cranston").put("Aaron Paul"))
                .put(
                    "episodes",
                    JSONArray().put(
                        JSONObject()
                            .put("season", 1)
                            .put("episode", 1)
                            .put("title", "Pilot")
                            .put("overview", "Walter White begins his transformation."),
                    ),
                ),
            baseUrl = null,
        )

        val meta = ExternalDiscoveryApi.catalogTitleDetailToCinemaMeta(detail, "tt0903747", "series")
        assertEquals("2008", meta.year)
        assertEquals("9.5", meta.rating)
        assertEquals("49 min", meta.runtime)
        assertEquals(listOf("Bryan Cranston", "Aaron Paul"), meta.cast)
        val ep = meta.episodes[1 to 1]
        assertNotNull(ep)
        assertEquals("Pilot", ep?.name)
        assertEquals("https://episodes.metahub.space/tt0903747/1/1/w780.jpg", ep?.thumbnailUrl)

        val searchItems = listOf(
            CatalogBrowseItem(imdbId = "tt9999999", id = "imdb:tt9999999", type = "movie", title = "Inception: Behind the Scenes"),
            CatalogBrowseItem(imdbId = "tt1375666", id = "imdb:tt1375666", type = "movie", title = "Inception"),
        )
        assertEquals("tt1375666", ExternalDiscoveryApi.pickBestCatalogSearchImdb(searchItems, "Inception"))

        assertTrue(ExternalImageCache.isAllowedUrl("https://episodes.metahub.space/tt0903747/1/1/w780.jpg"))
        assertTrue(ExternalImageCache.isAllowedUrl("https://image.tmdb.org/t/p/w500/abc.jpg"))
        assertTrue(ExternalImageCache.isAllowedUrl("https://m.media-amazon.com/images/M/abc.jpg"))
    }

    @Test
    fun mapsEngineDiscoverBrowseItemsToVideoPicksSkippingLiveAndDuplicates() {
        assertEquals("Popular", CINEMA_GENRES[0])
        assertEquals("Top Rated", CINEMA_GENRES[1])

        val browseItems = listOf(
            DiscoverItem(
                id = "youtube:live1234567",
                source = "youtube",
                itemId = "live1234567",
                title = "24/7 Lofi Live",
                creatorName = "Lofi Girl",
                isLive = true,
                durationSec = 3600L,
            ),
            DiscoverItem(
                id = "youtube:dQw4w9WgXcQ",
                source = "youtube",
                itemId = "dQw4w9WgXcQ",
                title = "Why Cinematography Changed",
                creatorName = "Nerdwriter1",
                creatorUrl = "https://www.youtube.com/@Nerdwriter1",
                url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                thumbnail = "/v1/discover/thumb/0123456789abcdef0123",
                durationSec = 1023L,
                publishedText = "3 weeks ago",
            ),
            DiscoverItem(
                id = "youtube:dQw4w9WgXcQ",
                source = "youtube",
                itemId = "dQw4w9WgXcQ",
                title = "Duplicate Entry",
                creatorName = "Nerdwriter1",
                durationSec = 1023L,
            ),
            DiscoverItem(
                id = "youtube:abc98765432",
                source = "youtube",
                itemId = "abc98765432",
                title = "Inside Quantum Computers",
                creatorName = "Veritasium",
                creatorUrl = "https://www.youtube.com/channel/UCHnyfMqiRRG1u-2MsSQLbXA",
                url = "https://www.youtube.com/watch?v=abc98765432",
                durationSec = 1458L,
                publishedText = "2 months ago",
            ),
        )

        val picks = ExternalDiscoveryApi.discoverBrowseItemsToVideoPicks(browseItems, apiBaseUrl = "http://127.0.0.1:8174")
        assertEquals(2, picks.size)
        assertEquals("dQw4w9WgXcQ", picks[0].videoId)
        assertEquals("Why Cinematography Changed", picks[0].title)
        assertEquals("Nerdwriter1", picks[0].channelName)
        assertEquals("https://www.youtube.com/@Nerdwriter1", picks[0].channelUrl)
        assertEquals("17:03", picks[0].durationText)
        assertEquals("3 weeks ago", picks[0].publishedText)
        assertEquals("http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123", picks[0].thumbUrl)
        assertEquals("https://www.youtube.com/watch?v=dQw4w9WgXcQ", picks[0].watchUrl)

        assertEquals("abc98765432", picks[1].videoId)
        assertEquals("Inside Quantum Computers", picks[1].title)
        assertEquals("Veritasium", picks[1].channelName)
        assertEquals("https://www.youtube.com/channel/UCHnyfMqiRRG1u-2MsSQLbXA", picks[1].channelUrl)
        assertEquals("24:18", picks[1].durationText)
        assertEquals("https://i.ytimg.com/vi/abc98765432/hqdefault.jpg", picks[1].thumbUrl)
    }

    @Test
    fun parsesYouTubeAudioStreamPicksHighestBitrateMp4WithFullDuration() {
        val payload = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "OK"))
            .put(
                "streamingData",
                JSONObject().put(
                    "adaptiveFormats",
                    JSONArray()
                        .put(
                            JSONObject()
                                .put("mimeType", "video/mp4; codecs=\"avc1.640028\"")
                                .put("bitrate", 2_500_000)
                                .put("approxDurationMs", "245000")
                                .put("url", "https://rr1.googlevideo.com/video"),
                        )
                        .put(
                            JSONObject()
                                .put("mimeType", "audio/mp4; codecs=\"mp4a.40.2\"")
                                .put("bitrate", 64_000)
                                .put("approxDurationMs", "245000")
                                .put("contentLength", "2193442")
                                .put("url", "https://rr1.googlevideo.com/aac64"),
                        )
                        .put(
                            JSONObject()
                                .put("mimeType", "audio/mp4; codecs=\"mp4a.40.2\"")
                                .put("bitrate", 131_072)
                                .put("approxDurationMs", "245120")
                                .put("contentLength", "5818745")
                                .put("url", "https://rr1.googlevideo.com/aac128"),
                        )
                        .put(
                            JSONObject()
                                .put("mimeType", "audio/mp4; codecs=\"mp4a.40.2\"")
                                .put("bitrate", 256_000)
                                .put("approxDurationMs", "245120")
                                .put("url", ""),
                        ),
                ),
            )
            .toString()

        val resolved = ExternalDiscoveryApi.parseYouTubeAudioStream(payload, "abc123XYZ89")
        assertNotNull(resolved)
        assertEquals("abc123XYZ89", resolved?.videoId)
        assertEquals("https://rr1.googlevideo.com/aac128", resolved?.streamUrl)
        assertEquals(245_120L, resolved?.durationMs)
        assertEquals(YT_VISIONOS_USER_AGENT, resolved?.userAgent)
        assertEquals("https://www.youtube.com/watch?v=abc123XYZ89", resolved?.watchUrl)
        assertEquals("audio/mp4", resolved?.contentType)
        assertEquals(5_818_745L, resolved?.contentLength)

        val webmAndMp4Payload = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "OK"))
            .put(
                "streamingData",
                JSONObject().put(
                    "adaptiveFormats",
                    JSONArray()
                        .put(
                            JSONObject()
                                .put("mimeType", "audio/webm; codecs=\"opus\"")
                                .put("bitrate", 160_000)
                                .put("approxDurationMs", "245000")
                                .put("contentLength", "5956710")
                                .put("url", "https://rr1.googlevideo.com/opus160"),
                        )
                        .put(
                            JSONObject()
                                .put("mimeType", "audio/mp4; codecs=\"mp4a.40.2\"")
                                .put("bitrate", 131_072)
                                .put("approxDurationMs", "245120")
                                .put("contentLength", "5818745")
                                .put("url", "https://rr1.googlevideo.com/aac128"),
                        ),
                ),
            )
            .toString()
        val webmResolved = ExternalDiscoveryApi.parseYouTubeAudioStream(webmAndMp4Payload, "abc123XYZ89")
        assertNotNull(webmResolved)
        assertEquals("abc123XYZ89", webmResolved?.videoId)
        assertEquals(245_000L, webmResolved?.durationMs)
        assertEquals(YT_VISIONOS_USER_AGENT, webmResolved?.userAgent)
        assertEquals("https://www.youtube.com/watch?v=abc123XYZ89", webmResolved?.watchUrl)
        assertEquals("https://rr1.googlevideo.com/opus160", webmResolved?.streamUrl)
        assertEquals("audio/webm", webmResolved?.contentType)
        assertEquals(5_956_710L, webmResolved?.contentLength)

        val lowerBitrateWebmPayload = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "OK"))
            .put(
                "streamingData",
                JSONObject().put(
                    "adaptiveFormats",
                    JSONArray()
                        .put(
                            JSONObject()
                                .put("mimeType", "audio/webm; codecs=\"opus\"")
                                .put("bitrate", 128_000)
                                .put("approxDurationMs", "245000")
                                .put("url", "https://rr1.googlevideo.com/opus128"),
                        )
                        .put(
                            JSONObject()
                                .put("mimeType", "audio/mp4; codecs=\"mp4a.40.2\"")
                                .put("bitrate", 131_072)
                                .put("approxDurationMs", "245120")
                                .put("contentLength", "5818745")
                                .put("url", "https://rr1.googlevideo.com/aac128"),
                        ),
                ),
            )
            .toString()
        val lowerWebm = ExternalDiscoveryApi.parseYouTubeAudioStream(lowerBitrateWebmPayload, "abc123XYZ89")
        assertNotNull(lowerWebm)
        assertEquals("https://rr1.googlevideo.com/opus128", lowerWebm?.streamUrl)
        assertEquals("audio/webm", lowerWebm?.contentType)
        assertEquals(-1L, lowerWebm?.contentLength)

        val untypedNative = ExternalDiscoveryApi.parseDiscoverAudioOutcome(
            JSONObject()
                .put("source", "youtube")
                .put("streamUrl", "https://rr1.googlevideo.com/unknown")
                .put("contentLength", 123456L),
            fallbackVideoId = "abc123XYZ89",
        )
        assertEquals(-1L, untypedNative.stream?.contentLength)

        val enrichedTrack = TrackItem(
            entry = Entry(key = "ext:song1", id = "ext:song1", title = "Song", size = 9_999L, sha256 = "", local = false, streamUrl = ""),
            title = "Song",
            artist = "Artist",
            album = "Enriched Album",
            albumKey = "enriched",
            hue = 0,
            seed = 1L,
            artUrl = "https://art.example/cover.jpg",
            albumBrowseId = "MPREb_123",
            track = 3,
            trackNo = "3",
        )
        val resolvedTrack = TrackItem(
            entry = Entry(key = "ext:song1", id = "ext:song1", title = "Song", size = 0L, sha256 = "", local = false, streamUrl = "https://rr1.googlevideo.com/opus128"),
            title = "Song",
            artist = "Artist",
            album = "",
            albumKey = "",
            hue = 0,
            seed = 1L,
            streamUserAgent = "UA",
            streamContentType = "audio/webm",
            streamContentLength = -1L,
            externalVideoId = "abc123XYZ89",
            externalSaveUrl = "https://www.youtube.com/watch?v=abc123XYZ89",
            externalSaveKind = "youtube",
            externalStreamSource = "YouTube",
        )
        val merged = MusicQueue.mergeResolvedStreamFields(enrichedTrack, resolvedTrack)
        assertEquals("Enriched Album", merged.album)
        assertEquals("https://art.example/cover.jpg", merged.artUrl)
        assertEquals("MPREb_123", merged.albumBrowseId)
        assertEquals(3, merged.track)
        assertEquals("https://rr1.googlevideo.com/opus128", merged.entry.streamUrl)
        assertEquals(0L, merged.entry.size)
        assertEquals("audio/webm", merged.streamContentType)
        assertEquals(-1L, merged.streamContentLength)
        assertEquals("abc123XYZ89", merged.externalVideoId)

        assertEquals(
            "CgtPVk1zcVZJemZCcyjT6aLYBjIKCgJVUxIEGgAg",
            ExternalDiscoveryApi.extractVisitorData("{\"VISITOR_DATA\":\"CgtPVk1zcVZJemZCcyjT6aLYBjIKCgJVUxIEGgAg\"}"),
        )

        val unplayable = JSONObject().put("playabilityStatus", JSONObject().put("status", "LOGIN_REQUIRED")).toString()
        assertEquals(null, ExternalDiscoveryApi.parseYouTubeAudioStream(unplayable, "abc123XYZ89"))

        val botBlocked = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "LOGIN_REQUIRED").put("reason", "Sign in to confirm you’re not a bot"))
            .toString()
        val botOutcome = ExternalDiscoveryApi.parseYouTubeAudioStreamOutcome(botBlocked, "abc123XYZ89")
        assertEquals(null, botOutcome.stream)
        assertTrue(botOutcome.networkBlocked)
        assertTrue(botOutcome.errorMessage.orEmpty().contains("bot check", ignoreCase = true))

        val ageGated = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "LOGIN_REQUIRED").put("reason", "Sign in to confirm your age"))
            .toString()
        val ageOutcome = ExternalDiscoveryApi.parseYouTubeAudioStreamOutcome(ageGated, "abc123XYZ89")
        assertEquals(null, ageOutcome.stream)
        assertEquals(false, ageOutcome.networkBlocked)
        assertTrue(ageOutcome.errorMessage.orEmpty().contains("age", ignoreCase = true))

        val progressiveOnly = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "OK"))
            .put(
                "streamingData",
                JSONObject().put(
                    "formats",
                    JSONArray().put(
                        JSONObject()
                            .put("mimeType", "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"")
                            .put("bitrate", 480_000)
                            .put("approxDurationMs", "195000")
                            .put("url", "https://rr2.googlevideo.com/prog18"),
                    ),
                ),
            )
            .toString()
        val progResolved = ExternalDiscoveryApi.parseYouTubeAudioStream(progressiveOnly, "abc123XYZ89")
        assertNotNull(progResolved)
        assertEquals("https://rr2.googlevideo.com/prog18", progResolved?.streamUrl)
        assertEquals(195_000L, progResolved?.durationMs)

        val relayWatch = DiscoverWatchResult(
            id = "youtube:FGBhQbmPwH8",
            source = "youtube",
            duration = 321L,
            streamUrl = "http://10.0.40.100:8174/v1/discover/stream/video-tok",
            qualities = listOf(
                VideoQualityOption(id = "480p", label = "480p", streamUrl = "http://10.0.40.100:8174/v1/discover/stream/video-tok"),
                VideoQualityOption(id = "audio", label = "Audio only", streamUrl = "http://10.0.40.100:8174/v1/discover/stream/audio-tok"),
            ),
        )
        val fromWatch = ExternalDiscoveryApi.extractAudioStreamFromDiscoverWatch(relayWatch, "FGBhQbmPwH8")
        assertNotNull(fromWatch)
        assertEquals("", fromWatch?.userAgent)
        assertEquals("http://10.0.40.100:8174/v1/discover/stream/audio-tok", fromWatch?.streamUrl)
        assertEquals(321_000L, fromWatch?.durationMs)
        assertEquals(null, ExternalDiscoveryApi.extractAudioStreamFromDiscoverWatch(relayWatch.copy(qualities = relayWatch.qualities.take(1)), "FGBhQbmPwH8"))

        assertTrue(ExternalDiscoveryApi.isYtmArtistBrowseId("UCRr1xG_2WIDs18a6cIiCxeA"))
        assertEquals(false, ExternalDiscoveryApi.isYtmArtistBrowseId("mb:056e4f3e-d505-4dad-8ec1-d04f521cbb56"))
        assertEquals(false, ExternalDiscoveryApi.isYtmArtistBrowseId("itunes:artist:Daft Punk"))
        assertTrue(ExternalDiscoveryApi.isYtmAlbumBrowseId("MPREb_abc123"))
        assertEquals(false, ExternalDiscoveryApi.isYtmAlbumBrowseId("mb:album123"))
        assertNull(ExternalDiscoveryApi.parseEngineYtmArtistPage(JSONObject(), "UCbad", fallbackName = ""))
        val fallback = ExternalDiscoveryApi.parseEngineYtmArtistPage(JSONObject(), "UCbad", fallbackName = "Daft Punk")
        assertEquals("Daft Punk", fallback?.name)
        assertEquals("UCbad", fallback?.browseId)
    }

    @Test
    fun parsesEngineSearchWithArtistSongAlbumAndBrowseLinks() {
        val search = ExternalDiscoveryApi.parseEngineYtmSearch(
            JSONObject(
                """{
                    "artists":[{"browseId":"UCprAFmT0C6O4X0ToEXpeFTQ","name":"Kendrick Lamar","subscribers":"2.31K subscribers"}],
                    "songs":[{"videoId":"phLb_SoPBlA","title":"Not Like Us","artist":"Kendrick Lamar",
                        "albumBrowseId":"MPREb_6OR990vuECL","durationSecs":275}],
                    "albums":[{"browseId":"MPREb_wCND3crJyDP","title":"GNX","year":"2024"}]
                }""",
            ),
            query = "Kendrick Lamar",
        )
        val artist = search.artists.single()
        assertEquals("UCprAFmT0C6O4X0ToEXpeFTQ", artist.browseId)
        assertEquals("Kendrick Lamar", artist.name)
        assertEquals("2.31K subscribers", artist.subscribers)
        val song = search.songs.single()
        assertEquals("phLb_SoPBlA", song.videoId)
        assertEquals("Not Like Us", song.title)
        assertEquals("Kendrick Lamar", song.artist)
        assertEquals("MPREb_6OR990vuECL", song.albumBrowseId)
        assertEquals("4:35", song.durationText)
        val album = search.albums.single()
        assertEquals("MPREb_wCND3crJyDP", album.browseId)
        assertEquals("GNX", album.title)
        assertEquals("2024", album.year)
    }

    @Test
    fun remembersStreamingArtForCollaboratorsAndPrimaryArtist() {
        val streamArt = "https://yt3.googleusercontent.com/blonde_cover=w544-h544-l90-rj"
        ExternalDiscoveryApi.rememberAlbumArtUrl("Frank Ocean & Friends", "Blonde", streamArt, notifySync = false)
        assertEquals(streamArt, ExternalDiscoveryApi.cachedAlbumArtUrl("Frank Ocean & Friends", "Blonde"))
        assertEquals(streamArt, ExternalDiscoveryApi.cachedAlbumArtUrl("Frank Ocean", "Blonde"))
    }

    @Test
    fun parsesEngineRadioYtmArtistAlbumAndTrackMetaPayloads() {
        val radioTracks = ExternalDiscoveryApi.parseEngineRadioTracks(
            JSONObject().put(
                "tracks",
                JSONArray()
                    .put(JSONObject().put("videoId", "ylXk1LBvIqU").put("title", "So What").put("artist", "Miles Davis").put("durationSecs", 564))
                    .put(
                        JSONObject()
                            .put("videoId", "-488UORrfJ0")
                            .put("title", "All Blues")
                            .put("artist", "Miles Davis")
                            .put("album", "Kind of Blue")
                            .put("durationSecs", 694)
                            .put("artUrl", "https://lh3.googleusercontent.com/def=w544-h544-l90-rj"),
                    ),
            ),
            excludeVideoIds = setOf("ylXk1LBvIqU"),
        )
        assertEquals(1, radioTracks.size)
        assertEquals("-488UORrfJ0", radioTracks[0].videoId)
        assertEquals("All Blues", radioTracks[0].title)
        assertEquals("Miles Davis", radioTracks[0].artist)
        assertEquals(694, radioTracks[0].durationSecs)
        assertEquals("https://lh3.googleusercontent.com/def=w544-h544-l90-rj", radioTracks[0].artUrl)

        val artistPage = ExternalDiscoveryApi.parseEngineYtmArtistPage(
            JSONObject()
                .put("browseId", "UCA2FXEWJelEn11VtIVlpnJA")
                .put("name", "Delete")
                .put("monthlyListeners", "250K monthly listeners")
                .put("songsBrowseId", "VLOLAK5uy_allDeleteSongs")
                .put("songsBrowseParams", "ggMCCAI%3D")
                .put("singlesBrowseId", "MPADUCA2FXEWJelEn11VtIVlpnJA")
                .put("singlesBrowseParams", "ggMHegUIAhoBAg%3D%3D")
                .put("radioPlaylistId", "RDEMpzh2RtUJWCF1EvTbxYyw7g")
                .put("radioParams", "wAEB")
                .put("radioVideoId", "xEI6RXTj1Lc")
                .put(
                    "topSongs",
                    JSONArray().put(
                        JSONObject()
                            .put("videoId", "xEI6RXTj1Lc")
                            .put("title", "Disco Weapon")
                            .put("artist", "Delete")
                            .put("durationSecs", 220),
                    ),
                ),
            fallbackBrowseId = "UCA2FXEWJelEn11VtIVlpnJA",
        )
        assertNotNull(artistPage)
        assertEquals("VLOLAK5uy_allDeleteSongs", artistPage?.songsBrowseId)
        assertEquals("ggMCCAI%3D", artistPage?.songsBrowseParams)
        assertEquals("MPADUCA2FXEWJelEn11VtIVlpnJA", artistPage?.singlesBrowseId)
        assertEquals("ggMHegUIAhoBAg%3D%3D", artistPage?.singlesBrowseParams)
        assertEquals("wAEB", artistPage?.radioParams)
        assertEquals("xEI6RXTj1Lc", artistPage?.radioVideoId)
        assertEquals("Disco Weapon", artistPage?.topSongs?.singleOrNull()?.title)
        assertEquals("RDEMpzh2RtUJWCF1EvTbxYyw7g", artistPage?.radioPlaylistId)
        assertEquals("xEI6RXTj1Lc", artistPage?.topSongs?.singleOrNull()?.videoId)
        assertEquals("3:40", artistPage?.topSongs?.singleOrNull()?.durationText)

        val albumPage = ExternalDiscoveryApi.parseEngineYtmAlbumPage(
            JSONObject()
                .put("browseId", "MPREb_inrainbows")
                .put("title", "In Rainbows")
                .put("artist", "Radiohead")
                .put("artistBrowseId", "UCartist123")
                .put("year", "2007")
                .put("tracks", JSONArray().put(JSONObject().put("videoId", "AbCdEf12345").put("title", "Nude").put("durationSecs", 255))),
            fallbackBrowseId = "MPREb_inrainbows",
        )
        assertNotNull(albumPage)
        assertEquals("In Rainbows", albumPage?.title)
        assertEquals("Radiohead", albumPage?.artist)
        assertEquals(1, albumPage?.tracks?.size)
        assertEquals("4:15", albumPage?.tracks?.singleOrNull()?.durationText)
        assertEquals("2007", albumPage?.year)
        assertEquals("Nude", albumPage?.tracks?.singleOrNull()?.title)

        val trackMeta = ExternalDiscoveryApi.parseEngineTrackAlbumMeta(
            JSONObject()
                .put("album", "Toxicity")
                .put("albumBrowseId", "MPREb_toxicity")
                .put("artist", "System of a Down")
                .put("year", "2001")
                .put("artUrl", "https://e-cdns-images.dzcdn.net/images/cover/tox/500x500.jpg")
                .put("trackNumber", 6)
                .put("mbid", "rg-123")
                .put("dzAlbum", "888"),
        )
        assertNotNull(trackMeta)
        assertEquals("Toxicity", trackMeta?.album)
        assertEquals("MPREb_toxicity", trackMeta?.albumBrowseId)
        assertEquals("System of a Down", trackMeta?.artist)
        assertEquals("2001", trackMeta?.year)
        assertEquals("https://e-cdns-images.dzcdn.net/images/cover/tox/500x500.jpg", trackMeta?.artUrl)
        assertEquals(6, trackMeta?.trackNumber)
        assertEquals("rg-123", trackMeta?.mbid)
        assertEquals("888", trackMeta?.dzAlbum)
        ExternalDiscoveryApi.rememberAlbumArtUrl("System of a Down", "Toxicity", trackMeta!!.artUrl, notifySync = false)
        assertEquals(trackMeta.artUrl, ExternalDiscoveryApi.cachedAlbumArtUrl("System of a Down", "Toxicity"))
    }

    @Test
    fun pickSpellingCorrectionDoesNotRewriteRecognizedExactQueriesLikeDelete() {
        val deleteSuggestions = listOf(
            "deleted",
            "delete",
            "delete ninajirachi",
            "delete ya djo",
        )
        assertEquals(null, ExternalDiscoveryApi.pickSpellingCorrection("delete", deleteSuggestions))
        assertEquals(
            "interstellar",
            ExternalDiscoveryApi.pickSpellingCorrection("interstelar", listOf("interstellar", "interstellar soundtrack")),
        )
        assertEquals(
            "nick fuentes",
            ExternalDiscoveryApi.pickSpellingCorrection("nivk fuentes", listOf("nick fuentes", "nick fuentes clips")),
        )
    }

    @Test
    fun routesAllDiscoveryArtMusicSpellingAndCatalogCallsThroughEngineWithZeroClearnet() = runBlocking {
        val seenPaths = CopyOnWriteArrayList<String>()
        val running = AtomicBoolean(true)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (running.get()) {
                val client = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    client.use { sock ->
                        sock.soTimeout = 3_000
                        val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                        val reqLine = reader.readLine() ?: return@use
                        var contentLength = 0
                        while (true) {
                            val line = reader.readLine()
                            if (line.isNullOrEmpty()) break
                            if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                            }
                        }
                        if (contentLength > 0) {
                            val chars = CharArray(contentLength)
                            var read = 0
                            while (read < contentLength) {
                                val n = reader.read(chars, read, contentLength - read)
                                if (n <= 0) break
                                read += n
                            }
                        }
                        val target = reqLine.split(' ').getOrNull(1).orEmpty()
                        val path = target.substringBefore('?')
                        val query = target.substringAfter('?', "")
                        seenPaths.add("$path?$query")
                        val (code, body) = when {
                            path == "/v1/catalog/browse" -> 200 to JSONObject().put(
                                "items",
                                JSONArray().put(
                                    JSONObject()
                                        .put("imdbId", "tt1375666")
                                        .put("type", "movie")
                                        .put("title", "Inception")
                                        .put("year", 2010)
                                        .put("rating", "8.8")
                                        .put("runtime", "148 min")
                                        .put("genres", JSONArray().put("Sci-Fi")),
                                ),
                            ).toString()
                            path == "/v1/catalog/title/tt1375666" -> 200 to JSONObject()
                                .put("imdbId", "tt1375666")
                                .put("type", "movie")
                                .put("title", "Inception")
                                .put("year", 2010)
                                .put("rating", "8.8")
                                .put("runtime", "148 min")
                                .put("cast", JSONArray().put("Leonardo DiCaprio"))
                                .toString()
                            path == "/v1/discover/browse" -> 200 to JSONObject().put(
                                "items",
                                JSONArray().put(
                                    JSONObject()
                                        .put("id", "youtube:dQw4w9WgXcQ")
                                        .put("source", "youtube")
                                        .put("itemId", "dQw4w9WgXcQ")
                                        .put("title", "Engine Video")
                                        .put("creatorName", "Veritasium")
                                        .put("url", "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
                                        .put("duration", 605),
                                ),
                            ).toString()
                            path == "/v1/discover/creators/search" -> 200 to JSONObject().put(
                                "results",
                                JSONArray().put(
                                    JSONObject()
                                        .put("id", "youtube:UC123")
                                        .put("source", "youtube")
                                        .put("name", "Veritasium")
                                        .put("handle", "@veritasium")
                                        .put("subscribers", "16M subscribers")
                                        .put("url", "https://www.youtube.com/@veritasium")
                                        .put("avatarUrl", "https://yt3.ggpht.com/avatar.jpg"),
                                ),
                            ).toString()
                            path == "/v1/discover/spelling" -> 200 to JSONObject()
                                .put("query", "interstelar")
                                .put("corrected", "interstellar")
                                .put("suggestions", JSONArray().put("interstellar").put("interstellar trailer"))
                                .toString()
                            path == "/v1/discover/album-art" -> 200 to JSONObject()
                                .put("artUrl", "https://is1-ssl.mzstatic.com/image/thumb/inrainbows/600x600bb.jpg")
                                .put("coverUrls", JSONArray().put("https://is1-ssl.mzstatic.com/image/thumb/inrainbows/600x600bb.jpg"))
                                .toString()
                            path == "/v1/discover/music" -> 200 to JSONObject()
                                .put("mood", "featured")
                                .put("query", "radiohead")
                                .put("artists", JSONArray().put(JSONObject().put("browseId", "UCradiohead").put("name", "Radiohead")))
                                .put("songs", JSONArray().put(JSONObject().put("id", "AbCdEf12345").put("videoId", "AbCdEf12345").put("title", "Nude").put("artist", "Radiohead").put("durationSecs", 255)))
                                .put("albums", JSONArray().put(JSONObject().put("browseId", "MPREb_inrainbows").put("title", "In Rainbows").put("artist", "Radiohead").put("year", "2007")))
                                .toString()
                            path == "/v1/discover/music/artist" && query.contains("section=songs") -> 200 to JSONObject()
                                .put("songs", JSONArray().put(JSONObject().put("videoId", "AbCdEf12345").put("title", "Nude").put("durationSecs", 255)))
                                .toString()
                            path == "/v1/discover/music/artist" && query.contains("section=releases") -> 200 to JSONObject()
                                .put("releases", JSONArray().put(JSONObject().put("browseId", "MPREb_inrainbows").put("title", "In Rainbows").put("year", "2007")))
                                .toString()
                            path == "/v1/discover/music/artist" -> 200 to JSONObject()
                                .put("browseId", "UCradiohead")
                                .put("name", "Radiohead")
                                .put("radioPlaylistId", "RDEM123")
                                .toString()
                            path == "/v1/discover/music/album" -> 200 to JSONObject()
                                .put("browseId", "MPREb_inrainbows")
                                .put("title", "In Rainbows")
                                .put("artist", "Radiohead")
                                .put("tracks", JSONArray().put(JSONObject().put("videoId", "AbCdEf12345").put("title", "Nude").put("durationSecs", 255)))
                                .toString()
                            path == "/v1/discover/music/radio" -> 200 to JSONObject()
                                .put("tracks", JSONArray().put(JSONObject().put("videoId", "ZyXwVu98765").put("title", "Reckoner").put("artist", "Radiohead").put("durationSecs", 290)))
                                .toString()
                            path == "/v1/discover/music/track-meta" -> 200 to JSONObject()
                                .put("album", "In Rainbows")
                                .put("artist", "Radiohead")
                                .put("year", "2007")
                                .put("artUrl", "https://is1-ssl.mzstatic.com/image/thumb/inrainbows/600x600bb.jpg")
                                .put("dzAlbum", "888")
                                .toString()
                            else -> 404 to """{"error":"not found"}"""
                        }
                        val bytes = body.toByteArray(Charsets.UTF_8)
                        val hdr = "HTTP/1.1 $code OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                        sock.getOutputStream().apply {
                            write(hdr.toByteArray(Charsets.UTF_8))
                            write(bytes)
                            flush()
                        }
                    }
                }.start()
            }
        }.apply {
            isDaemon = true
            start()
        }

        val clearnetHits = AtomicInteger(0)
        try {
            ExternalDiscoveryApi.clearnetRequestHook = { clearnetHits.incrementAndGet() }
            ExternalDiscoveryApi.configureLocalMeta("http://127.0.0.1:${server.localPort}", failClosed = false)

            assertEquals("tt1375666", ExternalDiscoveryApi.resolveTitleImdb("Inception", isSeries = false))
            assertEquals("2h 28m", ExternalDiscoveryApi.loadTitleMeta("tt1375666", isSeries = false)?.runtime)
            assertEquals("Inception", ExternalDiscoveryApi.discoverCinema("Popular").movies.singleOrNull()?.title)
            assertEquals("dQw4w9WgXcQ", ExternalDiscoveryApi.discoverYouTubeVideos("Science").singleOrNull()?.videoId)
            assertEquals("@veritasium", ExternalDiscoveryApi.searchCreatorsTypeahead("veritasium").singleOrNull()?.handle)
            assertEquals("interstellar", ExternalDiscoveryApi.fetchSpellingCorrection("interstelar"))
            assertEquals(
                "https://is1-ssl.mzstatic.com/image/thumb/inrainbows/600x600bb.jpg",
                ExternalDiscoveryApi.resolveAlbumArtUrl("Radiohead", "In Rainbows"),
            )
            assertEquals("Nude", ExternalDiscoveryApi.discoverMusic("featured", query = "radiohead").songs.singleOrNull()?.title)
            assertEquals("UCradiohead", ExternalDiscoveryApi.searchYouTubeMusic("radiohead", skipLocalMeta = true).artists.singleOrNull()?.browseId)
            assertEquals("RDEM123", ExternalDiscoveryApi.loadYtmArtist("UCradiohead", "Radiohead")?.radioPlaylistId)
            val song = ExternalDiscoveryApi.loadYtmArtistAllSongs(
                "UCradiohead", artistName = "Radiohead", artistBrowseId = "UCradiohead",
            ).single()
            assertEquals("AbCdEf12345", song.videoId)
            assertEquals("Nude", song.title)
            assertEquals("Radiohead", song.artist)
            assertEquals("UCradiohead", song.artistBrowseId)
            val release = ExternalDiscoveryApi.loadYtmArtistAllReleases("UCradiohead").single()
            assertEquals("MPREb_inrainbows", release.browseId)
            assertEquals("In Rainbows", release.title)
            assertEquals("2007", release.year)
            assertEquals("In Rainbows", ExternalDiscoveryApi.loadYtmAlbum("MPREb_inrainbows")?.title)
            assertEquals("ZyXwVu98765", ExternalDiscoveryApi.fetchRadioNext("AbCdEf12345", "Radiohead", "Nude").singleOrNull()?.videoId)
            assertEquals("ZyXwVu98765", ExternalDiscoveryApi.fetchPlaylistRadio("RDEM123").singleOrNull()?.videoId)
            assertEquals("In Rainbows", ExternalDiscoveryApi.resolveTrackAlbumMeta("AbCdEf12345", "Radiohead", "Nude")?.album)

            assertEquals("Engine-routed discovery must make ZERO clearnet requests", 0, clearnetHits.get())
            assertTrue(seenPaths.any { it.startsWith("/v1/discover/album-art?") })
            assertTrue(seenPaths.any { it.startsWith("/v1/discover/music?") })
            assertTrue(seenPaths.any { it.startsWith("/v1/discover/music/artist?") })
            assertTrue(seenPaths.any { it.startsWith("/v1/discover/music/album?") })
            assertTrue(seenPaths.any { it.startsWith("/v1/discover/music/radio?") })
            assertTrue(seenPaths.any { it.startsWith("/v1/discover/music/track-meta?") })
            assertTrue(seenPaths.any { it.startsWith("/v1/discover/spelling?") })
            assertTrue(seenPaths.any { it.startsWith("/v1/discover/creators/search?") })
        } finally {
            running.set(false)
            runCatching { server.close() }
            runCatching { acceptThread.join(500) }
        }
    }
}
