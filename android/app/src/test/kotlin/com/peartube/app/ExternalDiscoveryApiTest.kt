package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalDiscoveryApiTest {

    @Test
    fun extractsPrimaryArtistAndUpsizesArtwork() {
        assertEquals("Miles Davis", ExternalDiscoveryApi.extractPrimaryArtist("Miles Davis & John Coltrane"))
        assertEquals("Daft Punk", ExternalDiscoveryApi.extractPrimaryArtist("Daft Punk feat. Pharrell Williams"))
        assertEquals("Frank Ocean", ExternalDiscoveryApi.extractPrimaryArtist("Frank Ocean, André 3000"))
        assertEquals(
            "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/600x600bb.jpg",
            ExternalDiscoveryApi.upsizeArtworkUrl("http://is1-ssl.mzstatic.com/image/thumb/Music/v4/100x100bb.jpg"),
        )
    }

    @Test
    fun parsesItunesDiscoveryIntoDeduplicatedArtistsSongsAndAlbums() {
        val items = listOf(
            JSONObject()
                .put("trackId", 101L)
                .put("artistName", "Miles Davis & John Coltrane")
                .put("trackName", "So What")
                .put("collectionName", "Kind of Blue")
                .put("primaryGenreName", "Jazz")
                .put("artworkUrl100", "https://is1-ssl.mzstatic.com/image/thumb/a/100x100bb.jpg")
                .put("previewUrl", "https://audio-ssl.itunes.apple.com/preview1.m4a")
                .put("trackTimeMillis", 562_000L)
                .put("releaseDate", "1959-08-17T07:00:00Z"),
            JSONObject()
                .put("trackId", 102L)
                .put("artistName", "Miles Davis")
                .put("trackName", "Blue in Green")
                .put("collectionName", "Kind of Blue")
                .put("primaryGenreName", "Jazz")
                .put("artworkUrl100", "https://is1-ssl.mzstatic.com/image/thumb/a/100x100bb.jpg")
                .put("previewUrl", "https://audio-ssl.itunes.apple.com/preview2.m4a")
                .put("trackTimeMillis", 337_000L)
                .put("releaseDate", "1959-08-17T07:00:00Z"),
        )
        val parsed = ExternalDiscoveryApi.parseItunesDiscovery("jazz", "", items)
        assertEquals(1, parsed.artists.size)
        assertEquals("Miles Davis", parsed.artists[0].name)
        assertEquals(2, parsed.songs.size)
        assertEquals("So What", parsed.songs[0].title)
        assertEquals(562, parsed.songs[0].durationSecs)
        assertEquals(1, parsed.albums.size)
        assertEquals("Kind of Blue", parsed.albums[0].title)
        assertEquals("1959", parsed.albums[0].year)
        assertTrue(parsed.albums[0].artUrl.endsWith("/600x600bb.jpg"))
    }

    @Test
    fun extractsYtInitialDataAndParsesDirectChannelAndSearch() {
        val html = """
            <html><script>var ytInitialData = {"metadata":{"channelMetadataRenderer":{"externalId":"UC123","title":"3Blue1Brown","channelUrl":"https://www.youtube.com/channel/UC123","avatar":{"thumbnails":[{"url":"https://yt3.googleusercontent.com/pic=s900"}]}}},"header":{"pageHeaderRenderer":{"pageTitle":"3Blue1Brown","content":{"pageHeaderViewModel":{"metadata":{"contentMetadataViewModel":{"metadataRows":[{"metadataParts":[{"text":{"content":"@3blue1brown"}},{"text":{"content":"6.5M subscribers"}}]}]}}}}}}};</script></html>
        """.trimIndent()
        val json = ExternalDiscoveryApi.extractYtInitialData(html)
        assertNotNull(json)
        val direct = ExternalDiscoveryApi.parseDirectYouTubeChannel(requireNotNull(json), "3blue1brown")
        assertNotNull(direct)
        assertEquals("3Blue1Brown", direct?.name)
        assertEquals("@3blue1brown", direct?.handle)
        assertEquals("6.5M subscribers", direct?.subscribers)
        assertEquals("https://www.youtube.com/@3blue1brown", direct?.url)

        val searchJson = JSONObject().put(
            "contents",
            JSONArray().put(
                JSONObject().put(
                    "channelRenderer",
                    JSONObject()
                        .put("channelId", "UC999")
                        .put("title", JSONObject().put("simpleText", "Veritasium"))
                        .put("subscriberCountText", JSONObject().put("simpleText", "@veritasium"))
                        .put("videoCountText", JSONObject().put("simpleText", "16M subscribers"))
                        .put(
                            "thumbnail",
                            JSONObject().put(
                                "thumbnails",
                                JSONArray().put(JSONObject().put("url", "//yt3.ggpht.com/avatar")),
                            ),
                        ),
                ),
            ),
        )
        val search = ExternalDiscoveryApi.parseYouTubeChannelSearch(searchJson)
        assertEquals(1, search.size)
        assertEquals("Veritasium", search[0].name)
        assertEquals("@veritasium", search[0].handle)
        assertEquals("16M subscribers", search[0].subscribers)
        assertEquals("https://yt3.ggpht.com/avatar", search[0].avatarUrl)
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
    fun parsesCinemetaCatalogTitleMetaAndImdbSearch() {
        val catalogJson = JSONObject().put(
            "metas",
            JSONArray().put(
                JSONObject()
                    .put("id", "tt15239678")
                    .put("name", "Dune: Part Two")
                    .put("releaseInfo", "2024")
                    .put("imdbRating", "8.5")
                    .put("runtime", "166 min")
                    .put("genres", JSONArray().put("Sci-Fi").put("Adventure"))
                    .put("description", "Paul Atreides unites with Chani and the Fremen.")
                    .put("cast", JSONArray().put("Timothée Chalamet").put("Zendaya"))
                    .put("poster", "https://images.metahub.space/poster/medium/tt15239678/img")
                    .put("background", "https://images.metahub.space/background/medium/tt15239678/img"),
            ),
        ).toString()

        val items = ExternalDiscoveryApi.parseCinemetaCatalog(catalogJson, "movie")
        assertEquals(1, items.size)
        assertEquals("tt15239678", items[0].imdbId)
        assertEquals("Dune: Part Two", items[0].title)
        assertEquals("2024", items[0].year)
        assertEquals("8.5", items[0].rating)
        assertEquals("2h 46m", items[0].runtime)
        assertEquals(listOf("Sci-Fi", "Adventure"), items[0].genres)
        assertEquals(listOf("Timothée Chalamet", "Zendaya"), items[0].cast)

        val metaJson = JSONObject().put(
            "meta",
            JSONObject()
                .put("id", "tt0903747")
                .put("name", "Breaking Bad")
                .put("releaseInfo", "2008–2013")
                .put("imdbRating", "9.5")
                .put("runtime", "49 min")
                .put("genres", JSONArray().put("Crime").put("Drama"))
                .put("description", "A chemistry teacher diagnosed with cancer turns to cooking meth.")
                .put("cast", JSONArray().put("Bryan Cranston").put("Aaron Paul"))
                .put(
                    "videos",
                    JSONArray().put(
                        JSONObject()
                            .put("season", 1)
                            .put("episode", 1)
                            .put("name", "Pilot")
                            .put("overview", "Walter White begins his transformation."),
                    ),
                ),
        ).toString()

        val meta = ExternalDiscoveryApi.parseCinemetaTitleMeta(metaJson, "tt0903747", "series")
        assertNotNull(meta)
        assertEquals("2008", meta?.year)
        assertEquals("9.5", meta?.rating)
        assertEquals("49 min", meta?.runtime)
        val ep = meta?.episodes?.get(1 to 1)
        assertNotNull(ep)
        assertEquals("Pilot", ep?.name)
        assertEquals("https://episodes.metahub.space/tt0903747/1/1/w780.jpg", ep?.thumbnailUrl)

        val searchJson = JSONObject().put(
            "metas",
            JSONArray()
                .put(JSONObject().put("id", "tt9999999").put("name", "Inception: Behind the Scenes"))
                .put(JSONObject().put("id", "tt1375666").put("name", "Inception")),
        ).toString()
        assertEquals("tt1375666", ExternalDiscoveryApi.parseCinemetaSearchBestImdb(searchJson, "Inception"))

        assertTrue(ExternalImageCache.isAllowedUrl("https://episodes.metahub.space/tt0903747/1/1/w780.jpg"))
        assertTrue(ExternalImageCache.isAllowedUrl("https://image.tmdb.org/t/p/w500/abc.jpg"))
        assertTrue(ExternalImageCache.isAllowedUrl("https://m.media-amazon.com/images/M/abc.jpg"))
    }

    @Test
    fun parsesYouTubeVideoSearchSkipsLiveStreamsAndDeduplicates() {
        assertEquals("Popular", CINEMA_GENRES[0])
        assertEquals("Top Rated", CINEMA_GENRES[1])

        val liveRenderer = JSONObject()
            .put("videoId", "live1234567")
            .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "24/7 Lofi Live"))))
            .put("ownerText", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Lofi Girl"))))

        val validRenderer = JSONObject()
            .put("videoId", "dQw4w9WgXcQ")
            .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Why Cinematography Changed"))))
            .put(
                "ownerText",
                JSONObject().put(
                    "runs",
                    JSONArray().put(
                        JSONObject()
                            .put("text", "Nerdwriter1")
                            .put(
                                "navigationEndpoint",
                                JSONObject().put(
                                    "browseEndpoint",
                                    JSONObject().put("canonicalBaseUrl", "/@Nerdwriter1"),
                                ),
                            ),
                    ),
                ),
            )
            .put("lengthText", JSONObject().put("simpleText", "17:03"))
            .put("publishedTimeText", JSONObject().put("simpleText", "3 weeks ago"))

        val duplicateRenderer = JSONObject()
            .put("videoId", "dQw4w9WgXcQ")
            .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Duplicate Entry"))))
            .put("ownerText", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Nerdwriter1"))))
            .put("lengthText", JSONObject().put("simpleText", "17:03"))

        val secondRenderer = JSONObject()
            .put("videoId", "abc98765432")
            .put("title", JSONObject().put("simpleText", "Inside Quantum Computers"))
            .put(
                "ownerText",
                JSONObject().put(
                    "runs",
                    JSONArray().put(
                        JSONObject()
                            .put("text", "Veritasium")
                            .put(
                                "navigationEndpoint",
                                JSONObject().put(
                                    "browseEndpoint",
                                    JSONObject().put("browseId", "UCHnyfMqiRRG1u-2MsSQLbXA"),
                                ),
                            ),
                    ),
                ),
            )
            .put("lengthText", JSONObject().put("simpleText", "24:18"))
            .put("publishedTimeText", JSONObject().put("simpleText", "2 months ago"))

        val root = JSONObject().put(
            "contents",
            JSONArray()
                .put(JSONObject().put("videoRenderer", liveRenderer))
                .put(JSONObject().put("videoRenderer", validRenderer))
                .put(JSONObject().put("videoRenderer", duplicateRenderer))
                .put(JSONObject().put("videoRenderer", secondRenderer)),
        )

        val picks = ExternalDiscoveryApi.parseYouTubeVideoSearch(root)
        assertEquals(2, picks.size)
        assertEquals("dQw4w9WgXcQ", picks[0].videoId)
        assertEquals("Why Cinematography Changed", picks[0].title)
        assertEquals("Nerdwriter1", picks[0].channelName)
        assertEquals("https://www.youtube.com/@Nerdwriter1", picks[0].channelUrl)
        assertEquals("17:03", picks[0].durationText)
        assertEquals("3 weeks ago", picks[0].publishedText)
        assertEquals("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", picks[0].thumbUrl)
        assertEquals("https://www.youtube.com/watch?v=dQw4w9WgXcQ", picks[0].watchUrl)

        assertEquals("abc98765432", picks[1].videoId)
        assertEquals("Inside Quantum Computers", picks[1].title)
        assertEquals("Veritasium", picks[1].channelName)
        assertEquals("https://www.youtube.com/channel/UCHnyfMqiRRG1u-2MsSQLbXA", picks[1].channelUrl)
        assertEquals("24:18", picks[1].durationText)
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

        // When WebM/Opus is present alongside fragmented audio/mp4, prefer WebM/Opus for fast startup.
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
        assertEquals("https://rr1.googlevideo.com/opus160", webmResolved?.streamUrl)
        assertEquals("audio/webm", webmResolved?.contentType)
        assertEquals(5_956_710L, webmResolved?.contentLength)
        assertEquals(245_000L, webmResolved?.durationMs)
        assertEquals(YT_VISIONOS_USER_AGENT, webmResolved?.userAgent)
        assertEquals("https://www.youtube.com/watch?v=abc123XYZ89", webmResolved?.watchUrl)

        // Format preference beats raw bitrate (lower-bitrate WebM still wins over fragmented MP4)
        // and missing contentLength returns -1L.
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

        // Native discover.audio payload without explicit contentType must not seed contentLength.
        val untypedNative = ExternalDiscoveryApi.parseDiscoverAudioOutcome(
            JSONObject()
                .put("source", "youtube")
                .put("streamUrl", "https://rr1.googlevideo.com/unknown")
                .put("contentLength", 123456L),
            fallbackVideoId = "abc123XYZ89",
        )
        assertEquals(-1L, untypedNative.stream?.contentLength)

        // VISIONOS 1.04 request spec matches NewPipe v0.27.1 wire format and appends &cpn=.
        val visionReq = Youtube.buildVisionOsPlayerRequest(
            videoId = "VQH8ZTgna3Q",
            visitorData = "CgtVISITOR99",
            cpnOverride = "AbCdEfGh12345678",
            tOverride = "tParam123456",
        )
        assertEquals(
            "https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false&t=tParam123456&id=VQH8ZTgna3Q",
            visionReq.url,
        )
        assertEquals(YT_VISIONOS_USER_AGENT, visionReq.headers["User-Agent"])
        assertEquals("2", visionReq.headers["X-Goog-Api-Format-Version"])
        assertEquals(null, visionReq.headers["X-YouTube-Client-Name"])
        val visionBody = JSONObject(visionReq.body)
        assertEquals("AbCdEfGh12345678", visionBody.optString("cpn"))
        val visionClient = visionBody.getJSONObject("context").getJSONObject("client")
        assertEquals("1.04", visionClient.optString("clientVersion"))
        assertEquals("WATCH", visionClient.optString("clientScreen"))
        assertEquals("MOBILE", visionClient.optString("platform"))
        assertEquals("26.6.0.23O770", visionClient.optString("osVersion"))
        assertEquals("CgtVISITOR99", visionClient.optString("visitorData"))

        val withCpn = Youtube.parseYouTubeAudioStream(
            payload,
            "abc123XYZ89",
            cpn = "AbCdEfGh12345678",
        )
        assertEquals("https://rr1.googlevideo.com/aac128?cpn=AbCdEfGh12345678", withCpn?.streamUrl)
        assertEquals(
            "https://cdn.example/videoplayback?itag=140",
            Youtube.appendCpnToUrl("https://cdn.example/videoplayback?itag=140", "AbCdEfGh12345678"),
        )
        assertEquals(
            "http://127.0.0.1:8080/yt-360.mp4",
            Youtube.appendCpnToUrl("http://127.0.0.1:8080/yt-360.mp4", "AbCdEfGh12345678"),
        )

        // HLS manifest fallback when VISIONOS returns hlsManifestUrl without direct adaptive URLs.
        val hlsPayload = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "OK"))
            .put("videoDetails", JSONObject().put("lengthSeconds", "201"))
            .put(
                "streamingData",
                JSONObject()
                    .put("adaptiveFormats", JSONArray())
                    .put(
                        "hlsManifestUrl",
                        "https://manifest.googlevideo.com/api/manifest/hls_variant/id/VQH8ZTgna3Q/file/index.m3u8",
                    ),
            )
            .toString()
        val hlsResolved = ExternalDiscoveryApi.parseYouTubeAudioStream(hlsPayload, "VQH8ZTgna3Q")
        assertNotNull(hlsResolved)
        assertEquals(true, hlsResolved?.isHls)
        assertEquals("audio/mp4", hlsResolved?.contentType)
        assertEquals(201_000L, hlsResolved?.durationMs)
        assertEquals(-1L, hlsResolved?.contentLength)

        // Direct streams from later ladder clients must win over an HLS-only VISIONOS response,
        // while VISIONOS HLS is still returned when no client yields a direct stream.
        val seenLadderClients = mutableListOf<String>()
        val directWins = kotlinx.coroutines.runBlocking {
            Youtube.tryYouTubeAudioPlayerLadder("VQH8ZTgna3Q", "CgtVISITOR99") { req ->
                val clientName = JSONObject(req.body)
                    .optJSONObject("context")
                    ?.optJSONObject("client")
                    ?.optString("clientName")
                    .orEmpty()
                seenLadderClients.add(clientName)
                when (clientName) {
                    "VISIONOS" -> hlsPayload
                    "ANDROID" -> payload
                    else -> null
                }
            }
        }
        assertEquals(listOf("VISIONOS", "ANDROID"), seenLadderClients)
        assertEquals(false, directWins.first.stream?.isHls)
        assertEquals("https://rr1.googlevideo.com/aac128", directWins.first.stream?.streamUrl)

        val hlsFallbackWins = kotlinx.coroutines.runBlocking {
            Youtube.tryYouTubeAudioPlayerLadder("VQH8ZTgna3Q", "CgtVISITOR99") { req ->
                val clientName = JSONObject(req.body)
                    .optJSONObject("context")
                    ?.optJSONObject("client")
                    ?.optString("clientName")
                    .orEmpty()
                if (clientName == "VISIONOS") hlsPayload else null
            }
        }
        assertEquals(true, hlsFallbackWins.first.stream?.isHls)
        assertEquals(
            "https://manifest.googlevideo.com/api/manifest/hls_variant/id/VQH8ZTgna3Q/file/index.m3u8",
            hlsFallbackWins.first.stream?.streamUrl,
        )

        // Live HLS manifests must not be returned as cacheable VOD audio streams.
        val liveHlsPayload = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "OK"))
            .put("videoDetails", JSONObject().put("isLive", true).put("lengthSeconds", "0"))
            .put(
                "streamingData",
                JSONObject()
                    .put("adaptiveFormats", JSONArray())
                    .put(
                        "hlsManifestUrl",
                        "https://manifest.googlevideo.com/api/manifest/hls_variant/id/liveVid1234/file/index.m3u8",
                    ),
            )
            .toString()
        assertEquals(null, ExternalDiscoveryApi.parseYouTubeAudioStream(liveHlsPayload, "liveVid1234"))

        // Cumulative probe budget must reserve time inside an outer deadline so slow subsequent
        // clients never cause the outer timeout to cancel and discard a usable VISIONOS HLS result.
        val outerTimeoutMs = 200L
        val delayedHlsPreserved = kotlinx.coroutines.runBlocking {
            val deadlineMs = System.currentTimeMillis() + outerTimeoutMs
            kotlinx.coroutines.withTimeoutOrNull(outerTimeoutMs) {
                Youtube.tryYouTubeAudioPlayerLadder(
                    cleanId = "VQH8ZTgna3Q",
                    initialVisitor = "CgtVISITOR99",
                    directFallbackTimeoutMs = 150L,
                    deadlineMs = deadlineMs,
                    hlsReserveMs = 60L,
                ) { req ->
                    val clientName = JSONObject(req.body)
                        .optJSONObject("context")
                        ?.optJSONObject("client")
                        ?.optString("clientName")
                        .orEmpty()
                    if (clientName == "VISIONOS") {
                        kotlinx.coroutines.delay(50L)
                        hlsPayload
                    } else {
                        kotlinx.coroutines.delay(120L)
                        payload
                    }
                }
            }
        }
        assertNotNull(delayedHlsPreserved)
        assertEquals(true, delayedHlsPreserved!!.first.stream?.isHls)
        assertEquals(
            "https://manifest.googlevideo.com/api/manifest/hls_variant/id/VQH8ZTgna3Q/file/index.m3u8",
            delayedHlsPreserved.first.stream?.streamUrl,
        )

        // Merging resolved stream fields must preserve concurrent album enrichment and clear stale size.
        val enrichedTrack = TrackItem(
            entry = Entry(
                key = "ext:song1",
                id = "ext:song1",
                title = "Song",
                size = 9_999L,
                sha256 = "",
                local = false,
                streamUrl = "",
            ),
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
            entry = Entry(
                key = "ext:song1",
                id = "ext:song1",
                title = "Song",
                size = 0L,
                sha256 = "",
                local = false,
                streamUrl = "https://rr1.googlevideo.com/opus128",
            ),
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

        val unplayable = JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "LOGIN_REQUIRED"))
            .toString()
        assertEquals(null, ExternalDiscoveryApi.parseYouTubeAudioStream(unplayable, "abc123XYZ89"))

        val botBlocked = JSONObject()
            .put(
                "playabilityStatus",
                JSONObject()
                    .put("status", "LOGIN_REQUIRED")
                    .put("reason", "Sign in to confirm you’re not a bot"),
            )
            .toString()
        val botOutcome = ExternalDiscoveryApi.parseYouTubeAudioStreamOutcome(botBlocked, "abc123XYZ89")
        assertEquals(null, botOutcome.stream)
        assertTrue(botOutcome.networkBlocked)
        assertTrue(botOutcome.errorMessage.orEmpty().contains("bot check", ignoreCase = true))

        val ageGated = JSONObject()
            .put(
                "playabilityStatus",
                JSONObject()
                    .put("status", "LOGIN_REQUIRED")
                    .put("reason", "Sign in to confirm your age"),
            )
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
                VideoQualityOption(
                    id = "480p",
                    label = "480p",
                    streamUrl = "http://10.0.40.100:8174/v1/discover/stream/video-tok",
                ),
                VideoQualityOption(
                    id = "audio",
                    label = "Audio only",
                    streamUrl = "http://10.0.40.100:8174/v1/discover/stream/audio-tok",
                ),
            ),
        )
        val fromWatch = ExternalDiscoveryApi.extractAudioStreamFromDiscoverWatch(relayWatch, "FGBhQbmPwH8")
        assertNotNull(fromWatch)
        assertEquals("http://10.0.40.100:8174/v1/discover/stream/audio-tok", fromWatch?.streamUrl)
        assertEquals(321_000L, fromWatch?.durationMs)
        assertEquals("", fromWatch?.userAgent)
        val videoOnly = relayWatch.copy(qualities = relayWatch.qualities.take(1))
        assertEquals(null, ExternalDiscoveryApi.extractAudioStreamFromDiscoverWatch(videoOnly, "FGBhQbmPwH8"))

        assertTrue(ExternalDiscoveryApi.isYtmArtistBrowseId("UCRr1xG_2WIDs18a6cIiCxeA"))
        assertEquals(false, ExternalDiscoveryApi.isYtmArtistBrowseId("mb:056e4f3e-d505-4dad-8ec1-d04f521cbb56"))
        assertEquals(false, ExternalDiscoveryApi.isYtmArtistBrowseId("itunes:artist:Daft Punk"))
        assertTrue(ExternalDiscoveryApi.isYtmAlbumBrowseId("MPREb_abc123"))
        assertEquals(false, ExternalDiscoveryApi.isYtmAlbumBrowseId("mb:album123"))
        assertEquals(null, ExternalDiscoveryApi.parseYtmArtistPage("{}", "UCbad", fallbackName = "Daft Punk"))
    }

    @Test
    fun parsesYouTubeMusicRadioNextAndCleansTitlesAndThumbs() {
        val radioJson = JSONObject().put(
            "contents",
            JSONArray()
                .put(
                    JSONObject().put(
                        "playlistPanelVideoRenderer",
                        JSONObject()
                            .put("videoId", "ylXk1LBvIqU")
                            .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "So What (Official Audio)"))))
                            .put("shortBylineText", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Miles Davis - Topic"))))
                            .put("lengthText", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "9:24"))))
                            .put(
                                "thumbnail",
                                JSONObject().put(
                                    "thumbnails",
                                    JSONArray().put(JSONObject().put("url", "https://lh3.googleusercontent.com/abc=w60-h60-l90-rj")),
                                ),
                            ),
                    ),
                )
                .put(
                    JSONObject().put(
                        "playlistPanelVideoRenderer",
                        JSONObject()
                            .put("videoId", "-488UORrfJ0")
                            .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "All Blues (Official Audio)"))))
                            .put("shortBylineText", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Miles Davis"))))
                            .put("lengthText", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "11:34"))))
                            .put(
                                "thumbnail",
                                JSONObject().put(
                                    "thumbnails",
                                    JSONArray().put(JSONObject().put("url", "https://lh3.googleusercontent.com/def=w120-h120-l90-rj")),
                                ),
                            ),
                    ),
                )
                .put(
                    JSONObject().put(
                        "playlistPanelVideoRenderer",
                        JSONObject()
                            .put("videoId", "shortBumper")
                            .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Intro"))))
                            .put("shortBylineText", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Artist"))))
                            .put("lengthText", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "0:15")))),
                    ),
                ),
        ).toString()

        val tracks = ExternalDiscoveryApi.parseYouTubeRadioNext(radioJson, excludeVideoIds = setOf("ylXk1LBvIqU"))
        assertEquals(1, tracks.size)
        assertEquals("-488UORrfJ0", tracks[0].videoId)
        assertEquals("All Blues", tracks[0].title)
        assertEquals("Miles Davis", tracks[0].artist)
        assertEquals(694, tracks[0].durationSecs)
        assertEquals("https://lh3.googleusercontent.com/def=w544-h544-l90-rj", tracks[0].artUrl)
    }

    @Test
    fun parsesYtmSearchArtistPageAndAlbumPage() {
        val searchJson = JSONObject().put(
            "contents",
            JSONArray()
                .put(
                    JSONObject().put(
                        "musicCardShelfRenderer",
                        JSONObject()
                            .put(
                                "title",
                                JSONObject().put(
                                    "runs",
                                    JSONArray().put(
                                        JSONObject()
                                            .put("text", "Kendrick Lamar")
                                            .put(
                                                "navigationEndpoint",
                                                JSONObject().put(
                                                    "browseEndpoint",
                                                    JSONObject()
                                                        .put("browseId", "UCprAFmT0C6O4X0ToEXpeFTQ")
                                                        .put(
                                                            "browseEndpointContextSupportedConfigs",
                                                            JSONObject().put(
                                                                "browseEndpointContextMusicConfig",
                                                                JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ARTIST"),
                                                            ),
                                                        ),
                                                ),
                                            ),
                                    ),
                                ),
                            )
                            .put("subtitle", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Artist • 147M monthly audience")))),
                    ),
                )
                .put(
                    JSONObject().put(
                        "musicResponsiveListItemRenderer",
                        JSONObject()
                            .put("playlistItemData", JSONObject().put("videoId", "phLb_SoPBlA"))
                            .put(
                                "flexColumns",
                                JSONArray()
                                    .put(
                                        JSONObject().put(
                                            "musicResponsiveListItemFlexColumnRenderer",
                                            JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Not Like Us")))),
                                        ),
                                    )
                                    .put(
                                        JSONObject().put(
                                            "musicResponsiveListItemFlexColumnRenderer",
                                            JSONObject().put(
                                                "text",
                                                JSONObject().put(
                                                    "runs",
                                                    JSONArray()
                                                        .put(JSONObject().put("text", "Song"))
                                                        .put(JSONObject().put("text", " • "))
                                                        .put(JSONObject().put("text", "Kendrick Lamar"))
                                                        .put(JSONObject().put("text", " • "))
                                                        .put(JSONObject().put("text", "4:35")),
                                                ),
                                            ),
                                        ),
                                    ),
                            ),
                    ),
                )
                .put(
                    JSONObject().put(
                        "musicResponsiveListItemRenderer",
                        JSONObject()
                            .put(
                                "navigationEndpoint",
                                JSONObject().put(
                                    "browseEndpoint",
                                    JSONObject()
                                        .put("browseId", "MPREb_wCND3crJyDP")
                                        .put(
                                            "browseEndpointContextSupportedConfigs",
                                            JSONObject().put(
                                                "browseEndpointContextMusicConfig",
                                                JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ALBUM"),
                                            ),
                                        ),
                                ),
                            )
                            .put(
                                "flexColumns",
                                JSONArray()
                                    .put(
                                        JSONObject().put(
                                            "musicResponsiveListItemFlexColumnRenderer",
                                            JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "GNX")))),
                                        ),
                                    )
                                    .put(
                                        JSONObject().put(
                                            "musicResponsiveListItemFlexColumnRenderer",
                                            JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Album • Kendrick Lamar • 2024")))),
                                        ),
                                    ),
                            ),
                    ),
                ),
        ).toString()

        val search = ExternalDiscoveryApi.parseYtmSearch(searchJson, "Kendrick Lamar")
        assertEquals(1, search.artists.size)
        assertEquals("UCprAFmT0C6O4X0ToEXpeFTQ", search.artists[0].browseId)
        assertEquals("Kendrick Lamar", search.artists[0].name)
        assertEquals(1, search.songs.size)
        assertEquals("phLb_SoPBlA", search.songs[0].videoId)
        assertEquals("Not Like Us", search.songs[0].title)
        assertEquals("4:35", search.songs[0].durationText)
        assertEquals(1, search.albums.size)
        assertEquals("MPREb_wCND3crJyDP", search.albums[0].browseId)
        assertEquals("GNX", search.albums[0].title)
        assertEquals("2024", search.albums[0].year)

        val albumJson = JSONObject()
            .put(
                "header",
                JSONObject().put(
                    "musicResponsiveHeaderRenderer",
                    JSONObject()
                        .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "GNX"))))
                        .put("subtitle", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Album • 2024"))))
                        .put("straplineTextOne", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Kendrick Lamar")))),
                ),
            )
            .put(
                "contents",
                JSONArray().put(
                    JSONObject().put(
                        "musicResponsiveListItemRenderer",
                        JSONObject()
                            .put("playlistItemData", JSONObject().put("videoId", "YwUQ_5iV9pY"))
                            .put(
                                "flexColumns",
                                JSONArray().put(
                                    JSONObject().put(
                                        "musicResponsiveListItemFlexColumnRenderer",
                                        JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "wacced out murals")))),
                                    ),
                                ),
                            )
                            .put(
                                "fixedColumns",
                                JSONArray().put(
                                    JSONObject().put(
                                        "musicResponsiveListItemFixedColumnRenderer",
                                        JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "5:18")))),
                                    ),
                                ),
                            ),
                    ),
                ),
            )
            .toString()

        val albumPage = ExternalDiscoveryApi.parseYtmAlbumPage(albumJson, "MPREb_wCND3crJyDP")
        assertNotNull(albumPage)
        assertEquals("GNX", albumPage?.title)
        assertEquals("Kendrick Lamar", albumPage?.artist)
        assertEquals("2024", albumPage?.year)
        assertEquals(1, albumPage?.tracks?.size)
        assertEquals("wacced out murals", albumPage?.tracks?.get(0)?.title)
        assertEquals("5:18", albumPage?.tracks?.get(0)?.durationText)
    }

    @Test
    fun extractsAlbumBrowseIdFromSearchMenuAndInheritsTopResultArtist() {
        val searchJson = JSONObject().put(
            "contents",
            JSONArray().put(
                JSONObject().put(
                    "musicCardShelfRenderer",
                    JSONObject()
                        .put(
                            "title",
                            JSONObject().put(
                                "runs",
                                JSONArray().put(
                                    JSONObject()
                                        .put("text", "Kendrick Lamar")
                                        .put(
                                            "navigationEndpoint",
                                            JSONObject().put(
                                                "browseEndpoint",
                                                JSONObject()
                                                    .put("browseId", "UCprAFmT0C6O4X0ToEXpeFTQ")
                                                    .put(
                                                        "browseEndpointContextSupportedConfigs",
                                                        JSONObject().put(
                                                            "browseEndpointContextMusicConfig",
                                                            JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ARTIST"),
                                                        ),
                                                    ),
                                            ),
                                        ),
                                ),
                            ),
                        )
                        .put("subtitle", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Artist"))))
                        .put(
                            "contents",
                            JSONArray().put(
                                JSONObject().put(
                                    "musicResponsiveListItemRenderer",
                                    JSONObject()
                                        .put("playlistItemData", JSONObject().put("videoId", "AuikIJZpt_8"))
                                        .put(
                                            "flexColumns",
                                            JSONArray()
                                                .put(
                                                    JSONObject().put(
                                                        "musicResponsiveListItemFlexColumnRenderer",
                                                        JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "m.A.A.d city")))),
                                                    ),
                                                )
                                                .put(
                                                    JSONObject().put(
                                                        "musicResponsiveListItemFlexColumnRenderer",
                                                        JSONObject().put(
                                                            "text",
                                                            JSONObject().put(
                                                                "runs",
                                                                JSONArray()
                                                                    .put(JSONObject().put("text", "Song"))
                                                                    .put(JSONObject().put("text", " • "))
                                                                    .put(JSONObject().put("text", "5:50")),
                                                            ),
                                                        ),
                                                    ),
                                                ),
                                        )
                                        .put(
                                            "menu",
                                            JSONObject().put(
                                                "menuRenderer",
                                                JSONObject().put(
                                                    "items",
                                                    JSONArray().put(
                                                        JSONObject().put(
                                                            "menuNavigationItemRenderer",
                                                            JSONObject().put(
                                                                "navigationEndpoint",
                                                                JSONObject().put(
                                                                    "browseEndpoint",
                                                                    JSONObject()
                                                                        .put("browseId", "MPREb_6OR990vuECL")
                                                                        .put(
                                                                            "browseEndpointContextSupportedConfigs",
                                                                            JSONObject().put(
                                                                                "browseEndpointContextMusicConfig",
                                                                                JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ALBUM"),
                                                                            ),
                                                                        ),
                                                                ),
                                                            ),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        ),
                                ),
                            ),
                        ),
                ),
            ),
        ).toString()

        val result = ExternalDiscoveryApi.parseYtmSearch(searchJson, "Kendrick Lamar")
        assertEquals(1, result.songs.size)
        assertEquals("Kendrick Lamar", result.songs[0].artist)
        assertEquals("MPREb_6OR990vuECL", result.songs[0].albumBrowseId)
    }

    @Test
    fun parsesYtmNextTrackMetaWithAlbumYearAndUpsizedArt() {
        val nextJson = JSONObject().put(
            "contents",
            JSONObject().put(
                "playlistPanelVideoRenderer",
                JSONObject()
                    .put("videoId", "9cHbvRUALrc")
                    .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Pink + White"))))
                    .put(
                        "longBylineText",
                        JSONObject().put(
                            "runs",
                            JSONArray()
                                .put(
                                    JSONObject()
                                        .put("text", "Frank Ocean")
                                        .put(
                                            "navigationEndpoint",
                                            JSONObject().put(
                                                "browseEndpoint",
                                                JSONObject()
                                                    .put("browseId", "UCETYiBLjt2v-pcKSgf8pe6g")
                                                    .put(
                                                        "browseEndpointContextSupportedConfigs",
                                                        JSONObject().put(
                                                            "browseEndpointContextMusicConfig",
                                                            JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ARTIST"),
                                                        ),
                                                    ),
                                            ),
                                        ),
                                )
                                .put(JSONObject().put("text", " • "))
                                .put(
                                    JSONObject()
                                        .put("text", "Blonde")
                                        .put(
                                            "navigationEndpoint",
                                            JSONObject().put(
                                                "browseEndpoint",
                                                JSONObject()
                                                    .put("browseId", "MPREb_or9GipYFiAw")
                                                    .put(
                                                        "browseEndpointContextSupportedConfigs",
                                                        JSONObject().put(
                                                            "browseEndpointContextMusicConfig",
                                                            JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ALBUM"),
                                                        ),
                                                    ),
                                            ),
                                        ),
                                )
                                .put(JSONObject().put("text", " • "))
                                .put(JSONObject().put("text", "2016")),
                        ),
                    )
                    .put(
                        "thumbnail",
                        JSONObject().put(
                            "thumbnails",
                            JSONArray().put(
                                JSONObject().put("url", "https://yt3.googleusercontent.com/abc123=w120-h120-l90-rj"),
                            ),
                        ),
                    ),
            ),
        ).toString()

        val meta = ExternalDiscoveryApi.parseYtmNextTrackMeta(nextJson, "9cHbvRUALrc")
        assertNotNull(meta)
        assertEquals("Blonde", meta?.album)
        assertEquals("MPREb_or9GipYFiAw", meta?.albumBrowseId)
        assertEquals("Frank Ocean", meta?.artist)
        assertEquals("2016", meta?.year)
        assertEquals("https://yt3.googleusercontent.com/abc123=w544-h544-l90-rj", meta?.artUrl)
    }

    @Test
    fun picksStudioAlbumArtOverWrongSinglesAndRemembersStreamingArt() {
        val wrongOnly = JSONObject().put(
            "results",
            JSONArray()
                .put(
                    JSONObject()
                        .put("collectionName", "Moon River - Single")
                        .put("artistName", "Frank Ocean")
                        .put("artworkUrl100", "https://is1-ssl.mzstatic.com/image/thumb/wrong/100x100bb.jpg"),
                )
                .put(
                    JSONObject()
                        .put("collectionName", "Blonde (Instrumental)")
                        .put("artistName", "Frank Ocean")
                        .put("artworkUrl100", "https://is1-ssl.mzstatic.com/image/thumb/inst/100x100bb.jpg"),
                ),
        ).toString()
        // Neither matches the studio album strongly enough, so caller falls back to YTM instead of showing wrong art.
        assertEquals(null, ExternalDiscoveryApi.pickBestItunesAlbumArt(wrongOnly, "Frank Ocean", "Blonde"))

        val withStudio = JSONObject().put(
            "results",
            JSONArray()
                .put(
                    JSONObject()
                        .put("collectionName", "Currents B-Sides & Remixes - EP")
                        .put("artistName", "Tame Impala")
                        .put("artworkUrl100", "https://is1-ssl.mzstatic.com/image/thumb/bsides/100x100bb.jpg"),
                )
                .put(
                    JSONObject()
                        .put("collectionName", "Currents")
                        .put("artistName", "Tame Impala")
                        .put("artworkUrl100", "https://is1-ssl.mzstatic.com/image/thumb/currents/100x100bb.jpg"),
                ),
        ).toString()
        assertEquals(
            "https://is1-ssl.mzstatic.com/image/thumb/currents/600x600bb.jpg",
            ExternalDiscoveryApi.pickBestItunesAlbumArt(withStudio, "Tame Impala", "Currents"),
        )

        val streamArt = "https://yt3.googleusercontent.com/blonde_cover=w544-h544-l90-rj"
        ExternalDiscoveryApi.rememberAlbumArtUrl("Frank Ocean & Friends", "Blonde", streamArt)
        assertEquals(streamArt, ExternalDiscoveryApi.cachedAlbumArtUrl("Frank Ocean & Friends", "Blonde"))
        assertEquals(streamArt, ExternalDiscoveryApi.cachedAlbumArtUrl("Frank Ocean", "Blonde"))
    }

    @Test
    fun parseItunesTrackAlbumMetaPrefersStudioAlbumOverCompilation() {
        val body = JSONObject().put(
            "results",
            JSONArray()
                .put(
                    JSONObject()
                        .put("artistName", "Serj Tankian")
                        .put("collectionArtistName", "Various Artists")
                        .put("collectionName", "X Games: After Party")
                        .put("trackName", "Empty Walls")
                        .put("trackCount", 16)
                        .put("releaseDate", "2008-07-01T07:00:00Z")
                        .put("artworkUrl100", "https://is1-ssl.mzstatic.com/image/thumb/xgames/100x100bb.jpg"),
                )
                .put(
                    JSONObject()
                        .put("artistName", "Serj Tankian")
                        .put("collectionArtistName", "Serj Tankian")
                        .put("collectionName", "Elect the Dead")
                        .put("trackName", "Empty Walls")
                        .put("trackCount", 12)
                        .put("releaseDate", "2007-10-23T07:00:00Z")
                        .put("artworkUrl100", "https://is1-ssl.mzstatic.com/image/thumb/elect/100x100bb.jpg"),
                ),
        ).toString()

        val meta = ExternalDiscoveryApi.parseItunesTrackAlbumMeta(body, "Serj Tankian", "Empty Walls")
        assertEquals("Elect the Dead", meta?.album)
        assertEquals("2007", meta?.year)
        assertEquals("https://is1-ssl.mzstatic.com/image/thumb/elect/600x600bb.jpg", meta?.artUrl)
    }

    @Test
    fun parseMusicBrainzAndDeezerReturnCanonicalStudioAlbumIds() {
        val mbBody = JSONObject().put(
            "recordings",
            JSONArray().put(
                JSONObject()
                    .put("score", 100)
                    .put("title", "Empty Walls")
                    .put("first-release-date", "2007-10-23")
                    .put("artist-credit", JSONArray().put(JSONObject().put("name", "Serj Tankian")))
                    .put(
                        "releases",
                        JSONArray()
                            .put(
                                JSONObject()
                                    .put("id", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
                                    .put("title", "X Games: After Party")
                                    .put("status", "Official")
                                    .put("date", "2008-07-01")
                                    .put(
                                        "release-group",
                                        JSONObject()
                                            .put("id", "99999999-8888-7777-6666-555555555555")
                                            .put("primary-type", "Album")
                                            .put("secondary-types", JSONArray().put("Compilation")),
                                    ),
                            )
                            .put(
                                JSONObject()
                                    .put("id", "5a2b3c4d-1111-2222-3333-444455556666")
                                    .put("title", "Elect the Dead")
                                    .put("status", "Official")
                                    .put("date", "2007-10-23")
                                    .put(
                                        "release-group",
                                        JSONObject()
                                            .put("id", "12345678-aaaa-bbbb-cccc-1234567890ab")
                                            .put("primary-type", "Album"),
                                    ),
                            ),
                    ),
            ),
        ).toString()

        val mbMeta = ExternalDiscoveryApi.parseMusicBrainzTrackAlbumMeta(mbBody, "Serj Tankian", "Empty Walls")
        assertEquals("Elect the Dead", mbMeta?.album)
        assertEquals("2007", mbMeta?.year)
        assertEquals("5a2b3c4d111122223333444455556666", mbMeta?.mbid)
        assertEquals(
            "https://coverartarchive.org/release-group/12345678-aaaa-bbbb-cccc-1234567890ab/front-500",
            mbMeta?.artUrl,
        )

        val dzBody = JSONObject().put(
            "data",
            JSONArray().put(
                JSONObject()
                    .put("title", "Empty Walls")
                    .put("artist", JSONObject().put("name", "Serj Tankian"))
                    .put(
                        "album",
                        JSONObject()
                            .put("id", 344309437L)
                            .put("title", "Elect the Dead")
                            .put("cover_big", "https://cdn-images.dzcdn.net/images/cover/d43943b9f22dea62278c06d0cea64763/500x500-000000-80-0-0.jpg"),
                    ),
            ),
        ).toString()
        val dzMeta = ExternalDiscoveryApi.parseDeezerTrackAlbumMeta(dzBody, "Serj Tankian", "Empty Walls")
        assertEquals("Elect the Dead", dzMeta?.album)
        assertEquals("344309437", dzMeta?.dzAlbum)
    }

    @Test
    fun parseYtmSearchExcludesNonSongVideosAndPodcastsAndMergesFilteredResults() {
        fun watchEndpoint(videoId: String, musicVideoType: String?): JSONObject {
            val watch = JSONObject().put("videoId", videoId)
            if (musicVideoType != null) {
                watch.put(
                    "watchEndpointMusicSupportedConfigs",
                    JSONObject().put(
                        "watchEndpointMusicConfig",
                        JSONObject().put("musicVideoType", musicVideoType),
                    ),
                )
            }
            return JSONObject().put("watchEndpoint", watch)
        }

        fun songOrVideoRow(videoId: String, title: String, subtitle: String, musicVideoType: String?): JSONObject {
            val row = JSONObject()
                .put("playlistItemData", JSONObject().put("videoId", videoId))
                .put(
                    "flexColumns",
                    JSONArray()
                        .put(
                            JSONObject().put(
                                "musicResponsiveListItemFlexColumnRenderer",
                                JSONObject().put(
                                    "text",
                                    JSONObject().put(
                                        "runs",
                                        JSONArray().put(
                                            JSONObject()
                                                .put("text", title)
                                                .put("navigationEndpoint", watchEndpoint(videoId, musicVideoType)),
                                        ),
                                    ),
                                ),
                            ),
                        )
                        .put(
                            JSONObject().put(
                                "musicResponsiveListItemFlexColumnRenderer",
                                JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", subtitle)))),
                            ),
                        ),
                )
            return JSONObject().put("musicResponsiveListItemRenderer", row)
        }

        val topBody = JSONObject().put(
            "contents",
            JSONArray()
                .put(
                    JSONObject().put(
                        "musicCardShelfRenderer",
                        JSONObject()
                            .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Delete"))))
                            .put("subtitle", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Artist • 2.31K subscribers"))))
                            .put(
                                "onTap",
                                JSONObject().put(
                                    "browseEndpoint",
                                    JSONObject()
                                        .put("browseId", "UCA2FXEWJelEn11VtIVlpnJA")
                                        .put(
                                            "browseEndpointContextSupportedConfigs",
                                            JSONObject().put(
                                                "browseEndpointContextMusicConfig",
                                                JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ARTIST"),
                                            ),
                                        ),
                                ),
                            ),
                    ),
                )
                .put(songOrVideoRow("atvSong0001", "Payback", "Song • Delete • 4:02", "MUSIC_VIDEO_TYPE_ATV"))
                .put(songOrVideoRow("ugcClip0002", "Delete Lawz Viral Clip", "Video • Random Channel • 1.2M views • 12:30", "MUSIC_VIDEO_TYPE_UGC"))
                .put(songOrVideoRow("omvClip0003", "Delete Behind The Scenes", "Video • Vlog Channel • 400K views • 8:15", "MUSIC_VIDEO_TYPE_OMV"))
                .put(songOrVideoRow("podClip0004", "I Deleted Social Media", "Episode • Podcast Show • 45:00", "MUSIC_VIDEO_TYPE_PODCAST_EPISODE"))
                .put(songOrVideoRow("vidText0005", "Normal YouTube Video", "Video • Creator • 500K views • 10:11", null)),
        ).toString()

        val topParsed = ExternalDiscoveryApi.parseYtmSearch(topBody, "delete")
        assertEquals(listOf("UCA2FXEWJelEn11VtIVlpnJA"), topParsed.artists.map { it.browseId })
        assertEquals("2.31K subscribers", topParsed.artists[0].subscribers)
        assertEquals(listOf("atvSong0001"), topParsed.songs.map { it.videoId })

        val songsBody = JSONObject().put(
            "contents",
            JSONArray().put(songOrVideoRow("atvSong0002", "Formula", "Song • Delete • 3:48", "MUSIC_VIDEO_TYPE_ATV")),
        ).toString()

        val artistsBody = JSONObject().put(
            "contents",
            JSONArray()
                .put(
                    JSONObject().put(
                        "musicResponsiveListItemRenderer",
                        JSONObject()
                            .put(
                                "navigationEndpoint",
                                JSONObject().put(
                                    "browseEndpoint",
                                    JSONObject()
                                        .put("browseId", "UCA2FXEWJelEn11VtIVlpnJA")
                                        .put(
                                            "browseEndpointContextSupportedConfigs",
                                            JSONObject().put(
                                                "browseEndpointContextMusicConfig",
                                                JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ARTIST"),
                                            ),
                                        ),
                                ),
                            )
                            .put(
                                "flexColumns",
                                JSONArray()
                                    .put(
                                        JSONObject().put(
                                            "musicResponsiveListItemFlexColumnRenderer",
                                            JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Delete")))),
                                        ),
                                    )
                                    .put(
                                        JSONObject().put(
                                            "musicResponsiveListItemFlexColumnRenderer",
                                            JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Artist • 2.31K subscribers")))),
                                        ),
                                    ),
                            ),
                    ),
                )
                .put(
                    JSONObject().put(
                        "musicResponsiveListItemRenderer",
                        JSONObject()
                            .put(
                                "navigationEndpoint",
                                JSONObject().put(
                                    "browseEndpoint",
                                    JSONObject()
                                        .put("browseId", "UCdeleteVip000000000001")
                                        .put(
                                            "browseEndpointContextSupportedConfigs",
                                            JSONObject().put(
                                                "browseEndpointContextMusicConfig",
                                                JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ARTIST"),
                                            ),
                                        ),
                                ),
                            )
                            .put(
                                "flexColumns",
                                JSONArray()
                                    .put(
                                        JSONObject().put(
                                            "musicResponsiveListItemFlexColumnRenderer",
                                            JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Delete VIP")))),
                                        ),
                                    )
                                    .put(
                                        JSONObject().put(
                                            "musicResponsiveListItemFlexColumnRenderer",
                                            JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Artist • 1.2K subscribers")))),
                                        ),
                                    ),
                            ),
                    ),
                ),
        ).toString()

        val merged = ExternalDiscoveryApi.mergeYtmSearchResponses("delete", topBody, songsBody, artistsBody)
        assertEquals(listOf("UCA2FXEWJelEn11VtIVlpnJA", "UCdeleteVip000000000001"), merged.artists.map { it.browseId })
        assertEquals(listOf("atvSong0002", "atvSong0001"), merged.songs.map { it.videoId })
    }

    @Test
    fun pickSpellingCorrectionDoesNotRewriteRecognizedExactQueriesLikeDelete() {
        val deleteSuggestions = listOf(
            "deleted",
            "deleted version",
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
    fun parseYtmArtistPageExtractsFullDiscographyEndpointsAndParsesSongsAndReleases() {
        val artistBody = JSONObject()
            .put(
                "header",
                JSONObject().put(
                    "musicImmersiveHeaderRenderer",
                    JSONObject()
                        .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Delete"))))
                        .put(
                            "startRadioButton",
                            JSONObject().put(
                                "buttonRenderer",
                                JSONObject().put(
                                    "navigationEndpoint",
                                    JSONObject().put(
                                        "watchEndpoint",
                                        JSONObject()
                                            .put("videoId", "xEI6RXTj1Lc")
                                            .put("playlistId", "RDEMpzh2RtUJWCF1EvTbxYyw7g")
                                            .put("params", "wAEB"),
                                    ),
                                ),
                            ),
                        ),
                ),
            )
            .put(
                "contents",
                JSONArray()
                    .put(
                        JSONObject().put(
                            "musicShelfRenderer",
                            JSONObject()
                                .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Top songs"))))
                                .put(
                                    "bottomEndpoint",
                                    JSONObject().put(
                                        "browseEndpoint",
                                        JSONObject()
                                            .put("browseId", "VLOLAK5uy_allDeleteSongs")
                                            .put("params", "ggMCCAI%3D"),
                                    ),
                                )
                                .put("contents", JSONArray()),
                        ),
                    )
                    .put(
                        JSONObject().put(
                            "musicCarouselShelfRenderer",
                            JSONObject()
                                .put(
                                    "header",
                                    JSONObject().put(
                                        "musicCarouselShelfBasicHeaderRenderer",
                                        JSONObject()
                                            .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Singles & EPs"))))
                                            .put(
                                                "moreContentButton",
                                                JSONObject().put(
                                                    "buttonRenderer",
                                                    JSONObject().put(
                                                        "navigationEndpoint",
                                                        JSONObject().put(
                                                            "browseEndpoint",
                                                            JSONObject()
                                                                .put("browseId", "MPADUCA2FXEWJelEn11VtIVlpnJA")
                                                                .put("params", "ggMHegUIAhoBAg%3D%3D"),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                    ),
                                )
                                .put("contents", JSONArray()),
                        ),
                    ),
            )
            .toString()

        val artistPage = ExternalDiscoveryApi.parseYtmArtistPage(artistBody, "UCA2FXEWJelEn11VtIVlpnJA")
        assertNotNull(artistPage)
        assertEquals("VLOLAK5uy_allDeleteSongs", artistPage?.songsBrowseId)
        assertEquals("ggMCCAI%3D", artistPage?.songsBrowseParams)
        assertEquals("MPADUCA2FXEWJelEn11VtIVlpnJA", artistPage?.singlesBrowseId)
        assertEquals("ggMHegUIAhoBAg%3D%3D", artistPage?.singlesBrowseParams)
        assertEquals("RDEMpzh2RtUJWCF1EvTbxYyw7g", artistPage?.radioPlaylistId)
        assertEquals("wAEB", artistPage?.radioParams)
        assertEquals("xEI6RXTj1Lc", artistPage?.radioVideoId)

        val songsPageBody = JSONObject()
            .put(
                "contents",
                JSONArray()
                    .put(
                        JSONObject().put(
                            "musicResponsiveListItemRenderer",
                            JSONObject()
                                .put("playlistItemData", JSONObject().put("videoId", "xEI6RXTj1Lc"))
                                .put(
                                    "flexColumns",
                                    JSONArray()
                                        .put(
                                            JSONObject().put(
                                                "musicResponsiveListItemFlexColumnRenderer",
                                                JSONObject().put(
                                                    "text",
                                                    JSONObject().put(
                                                        "runs",
                                                        JSONArray().put(
                                                            JSONObject()
                                                                .put("text", "Disco Weapon")
                                                                .put(
                                                                    "navigationEndpoint",
                                                                    JSONObject().put(
                                                                        "watchEndpoint",
                                                                        JSONObject()
                                                                            .put("videoId", "xEI6RXTj1Lc")
                                                                            .put(
                                                                                "watchEndpointMusicSupportedConfigs",
                                                                                JSONObject().put(
                                                                                    "watchEndpointMusicConfig",
                                                                                    JSONObject().put("musicVideoType", "MUSIC_VIDEO_TYPE_ATV"),
                                                                                ),
                                                                            ),
                                                                    ),
                                                                ),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        )
                                        .put(
                                            JSONObject().put(
                                                "musicResponsiveListItemFlexColumnRenderer",
                                                JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Delete • 3:40")))),
                                            ),
                                        ),
                                ),
                        ),
                    )
                    .put(
                        JSONObject().put(
                            "musicResponsiveListItemRenderer",
                            JSONObject()
                                .put("playlistItemData", JSONObject().put("videoId", "ugcVideo999"))
                                .put(
                                    "flexColumns",
                                    JSONArray()
                                        .put(
                                            JSONObject().put(
                                                "musicResponsiveListItemFlexColumnRenderer",
                                                JSONObject().put(
                                                    "text",
                                                    JSONObject().put(
                                                        "runs",
                                                        JSONArray().put(
                                                            JSONObject()
                                                                .put("text", "Random Vlog")
                                                                .put(
                                                                    "navigationEndpoint",
                                                                    JSONObject().put(
                                                                        "watchEndpoint",
                                                                        JSONObject()
                                                                            .put("videoId", "ugcVideo999")
                                                                            .put(
                                                                                "watchEndpointMusicSupportedConfigs",
                                                                                JSONObject().put(
                                                                                    "watchEndpointMusicConfig",
                                                                                    JSONObject().put("musicVideoType", "MUSIC_VIDEO_TYPE_UGC"),
                                                                                ),
                                                                            ),
                                                                    ),
                                                                ),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        )
                                        .put(
                                            JSONObject().put(
                                                "musicResponsiveListItemFlexColumnRenderer",
                                                JSONObject().put("text", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Video • 10K views")))),
                                            ),
                                        ),
                                ),
                        ),
                    ),
            )
            .put("continuations", JSONArray().put(JSONObject().put("nextContinuationData", JSONObject().put("continuation", "nextTok123"))))
            .toString()

        val (songs, nextTok) = ExternalDiscoveryApi.parseYtmArtistSongsPage(songsPageBody, "Delete", "UCA2FXEWJelEn11VtIVlpnJA")
        assertEquals(listOf("xEI6RXTj1Lc"), songs.map { it.videoId })
        assertEquals("Disco Weapon", songs[0].title)
        assertEquals("nextTok123", nextTok)

        val releasesBody = JSONObject().put(
            "contents",
            JSONArray().put(
                JSONObject().put(
                    "musicTwoRowItemRenderer",
                    JSONObject()
                        .put("title", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Shut The Mind Up"))))
                        .put("subtitle", JSONObject().put("runs", JSONArray().put(JSONObject().put("text", "Single • 2020"))))
                        .put(
                            "navigationEndpoint",
                            JSONObject().put(
                                "browseEndpoint",
                                JSONObject()
                                    .put("browseId", "MPREb_shutTheMindUp")
                                    .put(
                                        "browseEndpointContextSupportedConfigs",
                                        JSONObject().put(
                                            "browseEndpointContextMusicConfig",
                                            JSONObject().put("pageType", "MUSIC_PAGE_TYPE_ALBUM"),
                                        ),
                                    ),
                            ),
                        ),
                ),
            ),
        ).toString()

        val releases = ExternalDiscoveryApi.parseYtmArtistReleasesList(releasesBody, "Delete")
        assertEquals(1, releases.size)
        assertEquals("MPREb_shutTheMindUp", releases[0].browseId)
        assertEquals("Shut The Mind Up", releases[0].title)
        assertEquals("2020", releases[0].year)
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

        fun get(target: Any, property: String): Any? = call(target, "get" + property.replaceFirstChar { it.uppercase() })
    }

    private data class PlayerRequest(val url: String, val headers: Map<String, String>, val body: String)

    private object Youtube {
        @Suppress("UNCHECKED_CAST")
        private fun request(spec: Any) = PlayerRequest(
            url = ByName.get(spec, "url") as String,
            headers = ByName.get(spec, "headers") as Map<String, String>,
            body = ByName.get(spec, "body") as String,
        )

        fun buildVisionOsPlayerRequest(
            videoId: String,
            visitorData: String,
            cpnOverride: String = "",
            tOverride: String = "",
        ): PlayerRequest {
            val profile = ByName.get(ExternalDiscoveryApi, "ytVisionOsClientProfile")
            val spec = ByName.call(
                ExternalDiscoveryApi, "buildYouTubePlayerRequest", videoId, profile, visitorData, cpnOverride, tOverride,
            )
            return request(spec!!)
        }

        fun parseYouTubeAudioStream(
            body: String,
            videoId: String,
            userAgent: String = YT_VISIONOS_USER_AGENT,
            cpn: String = "",
        ): ResolvedAudioStream? =
            ByName.call(ExternalDiscoveryApi, "parseYouTubeAudioStream", body, videoId, userAgent, cpn) as ResolvedAudioStream?

        fun appendCpnToUrl(rawUrl: String, cpn: String): String =
            ByName.call(ExternalDiscoveryApi, "appendCpnToUrl", rawUrl, cpn) as String

        suspend fun tryYouTubeAudioPlayerLadder(
            cleanId: String,
            initialVisitor: String,
            directFallbackTimeoutMs: Long = 3_500L,
            deadlineMs: Long = System.currentTimeMillis() + ExternalDiscoveryApi.RESOLVE_AUDIO_TIMEOUT_MS,
            hlsReserveMs: Long = 1_000L,
            fetchPlayer: suspend (PlayerRequest) -> String?,
        ): Pair<AudioStreamResolveOutcome, String> {
            val fetchSpec: suspend (Any) -> String? = { spec -> fetchPlayer(request(spec)) }
            return kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn<Pair<AudioStreamResolveOutcome, String>> { cont ->
                ByName.call(
                    ExternalDiscoveryApi,
                    "tryYouTubeAudioPlayerLadder",
                    cleanId,
                    initialVisitor,
                    directFallbackTimeoutMs,
                    deadlineMs,
                    hlsReserveMs,
                    fetchSpec,
                    cont,
                )
            }
        }
    }
}
