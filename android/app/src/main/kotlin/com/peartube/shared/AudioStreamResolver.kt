package com.peartube.shared

import com.peartube.app.AudioStreamBalancer
import com.peartube.app.AudioStreamResolveOutcome
import com.peartube.app.AudioStreamSource
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.FreshSessionNetwork
import com.peartube.app.ResolvedAudioStream
import com.peartube.app.TrackMatchVerifier
import com.peartube.app.YT_ANDROID_USER_AGENT
import com.peartube.app.YT_ANDROID_VR_USER_AGENT
import com.peartube.app.YT_IOS_USER_AGENT
import com.peartube.app.YT_TV_EMBEDDED_USER_AGENT
import com.peartube.app.YT_VISIONOS_USER_AGENT
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Collections
import java.util.Locale
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume

/**
 * Audio stream resolver and cancellable HTTP transport for YouTube InnerTube playback,
 * googlevideo late-range probing/re-resolution, engine `discover.audio` / `discover.watch`
 * delegation, and Bandcamp tralbum parsing.
 */
internal object AudioStreamResolver {
    private const val CONNECT_TIMEOUT_MS = 5_000
    private const val READ_TIMEOUT_MS = 7_000
    internal const val RESOLVE_AUDIO_TIMEOUT_MS = 15_000L
    private const val VISITOR_DATA_CONNECT_TIMEOUT_MS = 3_000
    private const val VISITOR_DATA_READ_TIMEOUT_MS = 3_500
    private const val AUDIO_PLAYER_CONNECT_TIMEOUT_MS = 4_000
    private const val AUDIO_PLAYER_READ_TIMEOUT_MS = 4_500
    internal const val MAX_HTTP_THREADS = 12
    private const val YT_CONSENT_COOKIE = "CONSENT=YES+cb.20210328-17-p0.en+FX+417"
    private const val RESOLVED_AUDIO_TTL_MS = 30 * 60_000L
    private const val VISITOR_DATA_TTL_MS = 15 * 60_000L

    /** The late-range probe reads this many bytes near [LATE_PROBE_MEDIA_MS] of media. */
    private const val LATE_PROBE_BYTES = 1024L
    private const val LATE_PROBE_MEDIA_MS = 90_000L
    private const val LATE_PROBE_TIMEOUT_MS = 5_000
    /** Fresh visitors tried when googlevideo cuts a reply after about a minute. */
    private const val LATE_PROBE_FRESH_VISITORS = 3

    /** Text-search audio sources that the engine's `discover.audio` must never use for a track. */
    private val TEXT_SEARCH_AUDIO_SOURCES = setOf(
        AudioStreamSource.BANDCAMP,
        AudioStreamSource.SOUNDCLOUD,
        AudioStreamSource.AUDIUS,
        AudioStreamSource.ODYSEE,
    )

    private val VISITOR_DATA_RE = Regex("\"VISITOR_DATA\"\\s*:\\s*\"([^\"]+)\"")
    private val SW_VISITOR_DATA_RE = Regex("\"(Cg[A-Za-z0-9_%=-]{100,})\"")
    private val ITAG_RE = Regex("""[?&]itag=(\d+)""")
    private val BANDCAMP_TRALBUM_RE = Regex("""data-tralbum="([^"]+)"""")

    private val httpExecutor = ThreadPoolExecutor(
        MAX_HTTP_THREADS,
        MAX_HTTP_THREADS,
        60L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(),
    ) { runnable ->
        Thread(runnable, "PearTubeDiscoverHttp").apply { isDaemon = true }
    }.apply {
        allowCoreThreadTimeOut(true)
    }

    private val resolvedAudioCache = TtlCache<ResolvedAudioStream>(RESOLVED_AUDIO_TTL_MS)
    @Volatile private var cachedVisitorData: Pair<Long, String>? = null
    private val swVisitorDataInFlight = AtomicReference<CompletableDeferred<String>?>(null)

    private data class YtAudioClientProfile(
        val nameId: String,
        val clientName: String,
        val clientVersion: String,
        val userAgent: String,
        val extraFields: Map<String, Any> = emptyMap(),
    )

    private val ytAudioClientLadder = listOf(
        YtAudioClientProfile(
            nameId = "101",
            clientName = "VISIONOS",
            clientVersion = "1.02",
            userAgent = YT_VISIONOS_USER_AGENT,
            extraFields = mapOf(
                "deviceMake" to "Apple",
                "deviceModel" to "RealityDevice17,1",
                "osName" to "visionOS",
                "osVersion" to "26.5.23O471",
            ),
        ),
        YtAudioClientProfile(
            nameId = "3",
            clientName = "ANDROID",
            clientVersion = "20.10.38",
            userAgent = YT_ANDROID_USER_AGENT,
            extraFields = mapOf("androidSdkVersion" to 35),
        ),
        YtAudioClientProfile(
            nameId = "5",
            clientName = "IOS",
            clientVersion = "20.10.4",
            userAgent = YT_IOS_USER_AGENT,
            extraFields = mapOf(
                "deviceMake" to "Apple",
                "deviceModel" to "iPhone16,2",
                "osName" to "iPhone",
                "osVersion" to "18.3.2.22D82",
            ),
        ),
        YtAudioClientProfile(
            nameId = "28",
            clientName = "ANDROID_VR",
            clientVersion = "1.65.10",
            userAgent = YT_ANDROID_VR_USER_AGENT,
            extraFields = mapOf(
                "deviceMake" to "Oculus",
                "deviceModel" to "Quest 3",
                "osName" to "Android",
                "osVersion" to "12L",
                "androidSdkVersion" to 32,
            ),
        ),
        // Embedded/TV players run inside trusted host apps and rarely see the
        // visitor sign-in wall, so they extend the ladder on flagged routes.
        YtAudioClientProfile(
            nameId = "85",
            clientName = "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
            clientVersion = "2.0",
            userAgent = YT_TV_EMBEDDED_USER_AGENT,
            extraFields = mapOf("clientScreen" to "EMBED"),
        ),
        YtAudioClientProfile(
            nameId = "56",
            clientName = "WEB_EMBEDDED_PLAYER",
            clientVersion = "1.20250310.01.00",
            userAgent = YT_TV_EMBEDDED_USER_AGENT,
            extraFields = mapOf("clientScreen" to "EMBED"),
        ),
    )

    private data class YouTubeStreamOrigin(
        val videoId: String,
        val profile: YtAudioClientProfile,
        val format: String,
    )

    /** Which video and client signed each recently resolved googlevideo URL. */
    private val youTubeStreamOrigins = Collections.synchronizedMap(
        object : LinkedHashMap<String, YouTubeStreamOrigin>() {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, YouTubeStreamOrigin>) = size > 64
        },
    )

    private class AudioCand(
        val url: String,
        val formatId: String,
        val isWebm: Boolean,
        val isMp4: Boolean,
        val contentType: String,
        val bitrate: Long,
        val durationMs: Long,
        val contentLength: Long,
    )

    private fun buildYtClientContext(profile: YtAudioClientProfile, visitor: String = ""): JSONObject =
        JSONObject().put(
            "client",
            JSONObject()
                .put("clientName", profile.clientName)
                .put("clientVersion", profile.clientVersion)
                .put("hl", "en")
                .put("gl", "US")
                .apply {
                    for ((k, v) in profile.extraFields) put(k, v)
                    if (visitor.isNotEmpty()) put("visitorData", visitor)
                },
        )

    private fun buildYtClientHeaders(profile: YtAudioClientProfile, visitor: String = ""): Map<String, String> =
        LinkedHashMap<String, String>().apply {
            put("Content-Type", "application/json")
            put("User-Agent", profile.userAgent)
            put("X-YouTube-Client-Name", profile.nameId)
            put("X-YouTube-Client-Version", profile.clientVersion)
            if (visitor.isNotEmpty()) put("X-Goog-Visitor-Id", visitor)
        }

    private suspend fun postYouTubePlayer(
        cleanId: String,
        profile: YtAudioClientProfile,
        visitor: String,
    ): String? {
        val payload = JSONObject()
            .put("videoId", cleanId)
            .put("contentCheckOk", true)
            .put("racyCheckOk", true)
            .put("context", buildYtClientContext(profile, visitor))
        return httpPostText(
            url = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
            body = payload.toString(),
            headers = buildYtClientHeaders(profile, visitor),
            connectTimeoutMs = AUDIO_PLAYER_CONNECT_TIMEOUT_MS,
            readTimeoutMs = AUDIO_PLAYER_READ_TIMEOUT_MS,
        )
    }

    private fun cachedAudioStream(cacheKey: String, excludeSources: Set<AudioStreamSource>): ResolvedAudioStream? {
        val cached = resolvedAudioCache.get(cacheKey) ?: return null
        val src = AudioStreamSource.fromId(cached.source)
        return cached.takeIf { src == null || src !in excludeSources }
    }

    /**
     * A new signed URL for the format behind [refusedUrl] once googlevideo starts refusing it:
     * the same video, client and user agent, and the same itag and audio track. Null when
     * [refusedUrl] was not resolved here, or the player no longer offers that exact format.
     */
    suspend fun refreshYouTubeAudioUrl(refusedUrl: String): String? = withContext(Dispatchers.IO) {
        val origin = youTubeStreamOrigins[refusedUrl] ?: return@withContext null
        var lastUrl: String? = null
        for (attempt in 0..LATE_PROBE_FRESH_VISITORS) {
            val visitor = fetchYouTubeVisitorData(origin.videoId, forceFresh = attempt > 0)
            if (attempt > 0 && visitor.isEmpty()) break
            val body = postYouTubePlayer(origin.videoId, origin.profile, visitor) ?: return@withContext lastUrl
            val streamingData = runCatching { JSONObject(body).optJSONObject("streamingData") }.getOrNull()
                ?: return@withContext lastUrl
            val best = pickYouTubeAudio(youTubeAudioCandidates(streamingData).filter { it.formatId == origin.format })
                ?: return@withContext lastUrl
            youTubeStreamOrigins[best.url] = origin
            lastUrl = best.url
            if (!isLateRangeRefused(best.url, best.contentLength, best.durationMs, origin.profile.userAgent)) {
                if (attempt > 0) cachedVisitorData = System.currentTimeMillis() to visitor
                return@withContext best.url
            }
            // googlevideo cuts this visitor's URLs after about a minute: never mint with it again.
            // The sw.js_data fallback caches even fresh visitors, so clear after every refusal.
            cachedVisitorData = null
        }
        lastUrl
    }

    /**
     * Whether googlevideo refuses a range near the one-minute mark of [url]. Replies minted for
     * a flagged visitor serve only about the first minute of media, then answer 403.
     * HLS, non-googlevideo hosts and unknown sizes are never reported refused.
     */
    private fun isLateRangeRefused(
        url: String,
        contentLength: Long,
        durationMs: Long,
        userAgent: String,
        isHls: Boolean = false,
    ): Boolean {
        if (isHls || contentLength <= LATE_PROBE_BYTES || durationMs <= 0L) return false
        val host = runCatching { URL(url).host.lowercase() }.getOrNull() ?: return false
        if (host != "googlevideo.com" && !host.endsWith(".googlevideo.com")) return false
        val start = minOf(
            contentLength - LATE_PROBE_BYTES,
            contentLength * minOf(LATE_PROBE_MEDIA_MS, durationMs) / durationMs,
        )
        val probeUrl = url + (if ('?' in url) "&" else "?") + "range=$start-${start + LATE_PROBE_BYTES - 1}"
        var conn: HttpURLConnection? = null
        return try {
            conn = FreshSessionNetwork.openFreshSessionConnection(URL(probeUrl)).apply {
                requestMethod = "GET"
                connectTimeout = LATE_PROBE_TIMEOUT_MS
                readTimeout = LATE_PROBE_TIMEOUT_MS
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", userAgent)
            }
            val code = conn.responseCode
            if (code == 403) {
                logDiscoverWarn("googlevideo refused the late range at byte $start (HTTP 403)")
                true
            } else {
                if (code !in 200..299) logDiscoverWarn("late range probe at byte $start -> HTTP $code")
                false
            }
        } catch (e: Exception) {
            logDiscoverWarn("late range probe failed: ${e.javaClass.simpleName}: ${e.message}")
            false
        } finally {
            conn?.disconnect()
        }
    }

    private fun isLateRangeRefused(stream: ResolvedAudioStream): Boolean =
        isLateRangeRefused(stream.streamUrl, stream.contentLength, stream.durationMs, stream.userAgent, stream.isHls)

    /** Playable audio formats: adaptive audio, or progressive formats when there is none. */
    private fun youTubeAudioCandidates(streamingData: JSONObject): List<AudioCand> {
        fun read(list: String, accept: (String) -> Boolean): List<AudioCand> {
            val formats = streamingData.optJSONArray(list) ?: return emptyList()
            val out = ArrayList<AudioCand>()
            for (i in 0 until formats.length()) {
                val f = formats.optJSONObject(i) ?: continue
                val url = f.optString("url").trim()
                val mime = f.optString("mimeType").trim()
                if (url.isEmpty() || !accept(mime)) continue
                val baseMime = mime.substringBefore(';').trim().lowercase(Locale.ROOT)
                val approxDur = f.optString("approxDurationMs").toLongOrNull()
                    ?: f.optLong("approxDurationMs", 0L)
                val contentLen = (
                    f.optString("contentLength").toLongOrNull()
                        ?: f.optLong("contentLength", -1L)
                    ).takeIf { it > 0L } ?: -1L
                val itag = f.optString("itag").ifEmpty { ITAG_RE.find(url)?.groupValues?.get(1).orEmpty() }
                val track = f.optJSONObject("audioTrack")?.optString("id").orEmpty()
                out.add(
                    AudioCand(
                        url = url,
                        formatId = "$itag|$track|${f.optString("xtags")}",
                        isWebm = baseMime == "audio/webm",
                        isMp4 = baseMime == "audio/mp4" || baseMime == "video/mp4",
                        contentType = baseMime.ifBlank { "audio/mp4" },
                        bitrate = f.optLong("bitrate", 0L).coerceAtLeast(0L),
                        durationMs = approxDur.coerceAtLeast(0L),
                        contentLength = contentLen,
                    ),
                )
            }
            return out
        }
        return read("adaptiveFormats") { it.startsWith("audio/", ignoreCase = true) }
            .ifEmpty { read("formats") { true } }
    }

    private fun pickYouTubeAudio(candidates: List<AudioCand>): AudioCand? {
        // Prefer WebM/Opus (itag 251): EBML Info + Tracks + Cues sit in the first ~1 KiB, so
        // oxideav-mkv opens on the first read (~300 ms) instead of oxideav-mp4 walking every
        // DASH moof fragment to EOF across serial Range chunks (~4–20 s).
        val webmPool = candidates.filter { it.isWebm }
        val mp4Pool = candidates.filter { it.isMp4 }
        val chosenPool = when {
            webmPool.isNotEmpty() -> webmPool
            mp4Pool.isNotEmpty() -> mp4Pool
            else -> candidates
        }
        return chosenPool.maxByOrNull { it.bitrate }
    }

    private suspend fun tryYouTubeAudioPlayerLadder(
        cleanId: String,
        initialVisitor: String,
    ): Pair<AudioStreamResolveOutcome, String> {
        var activeVisitor = initialVisitor
        var lastFailure: AudioStreamResolveOutcome? = null
        for (profile in ytAudioClientLadder) {
            currentCoroutineContext().ensureActive()
            val body = postYouTubePlayer(cleanId, profile, activeVisitor) ?: continue
            val nextVisitor = runCatching {
                JSONObject(body).optJSONObject("responseContext")?.optString("visitorData").orEmpty().trim()
            }.getOrDefault("")
            if (nextVisitor.isNotEmpty()) activeVisitor = nextVisitor
            val outcome = parseYouTubeAudioStreamOutcome(body, cleanId, profile.userAgent)
            if (outcome.stream != null) {
                youTubeStreamOrigins[outcome.stream.streamUrl] =
                    YouTubeStreamOrigin(cleanId, profile, outcome.stream.youTubeFormat)
                return outcome to activeVisitor
            }
            if (!outcome.errorMessage.isNullOrBlank()) lastFailure = outcome
            // Egress-level bot check: stop hammering remaining InnerTube client profiles.
            if (outcome.networkBlocked) break
        }
        return (lastFailure ?: AudioStreamResolveOutcome()) to activeVisitor
    }

    fun extractAudioStreamFromDiscoverWatch(
        watch: DiscoverWatchResult,
        videoId: String,
        source: String = AudioStreamSource.HOME_RELAY.id,
    ): ResolvedAudioStream? {
        val rawUrl = watch.qualities.firstOrNull {
            it.id.equals("audio", ignoreCase = true) && it.streamUrl.isNotBlank()
        }?.streamUrl?.trim() ?: return null
        val absoluteUrl = if (rawUrl.startsWith("/")) {
            val base = DiscoveryMetaCache.localApiBaseUrl?.trimEnd('/') ?: return null
            "$base$rawUrl"
        } else {
            rawUrl
        }
        if (!absoluteUrl.startsWith("http://", ignoreCase = true) &&
            !absoluteUrl.startsWith("https://", ignoreCase = true)
        ) {
            return null
        }
        return ResolvedAudioStream(
            videoId = videoId,
            streamUrl = absoluteUrl,
            durationMs = (watch.duration ?: 0L).coerceAtLeast(0L) * 1000L,
            userAgent = "",
            watchUrl = "https://www.youtube.com/watch?v=$videoId",
            source = source,
        )
    }

    private suspend fun resolveYouTubeAudioViaEngineWatch(
        cleanId: String,
        preferHomeRelay: Boolean = false,
    ): ResolvedAudioStream? {
        if (!DiscoveryMetaCache.hasEngineEndpoint()) return null
        val watch = DiscoveryMetaCache.localMetaClient.discoverWatch(
            url = "https://www.youtube.com/watch?v=$cleanId",
            source = "youtube",
            quality = "audio",
            audioOnly = true,
            preferHomeRelay = preferHomeRelay,
        ).getOrNull() ?: return null
        return extractAudioStreamFromDiscoverWatch(
            watch = watch,
            videoId = cleanId,
            source = if (preferHomeRelay) AudioStreamSource.HOME_RELAY.id else AudioStreamSource.YOUTUBE.id,
        )
    }

    suspend fun resolveYouTubeAudioStreamOutcome(
        videoId: String,
        totalTimeoutMs: Long = RESOLVE_AUDIO_TIMEOUT_MS,
        excludeSources: Set<AudioStreamSource> = emptySet(),
    ): AudioStreamResolveOutcome = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta) return@withContext AudioStreamResolveOutcome()
        val cleanId = videoId.trim()
        if (cleanId.isEmpty()) return@withContext AudioStreamResolveOutcome()
        cachedAudioStream(cleanId, excludeSources)?.let { return@withContext AudioStreamResolveOutcome(stream = it) }

        val now = System.currentTimeMillis()
        withTimeoutOrNull(totalTimeoutMs.coerceAtLeast(1L)) {
            var outcome = AudioStreamResolveOutcome()
            val ytAllowed = AudioStreamSource.YOUTUBE !in excludeSources &&
                AudioStreamBalancer.isAvailable(AudioStreamSource.YOUTUBE)

            if (ytAllowed) {
                val hadCachedVisitor = cachedVisitorData?.let { (ts, vd) ->
                    now - ts < VISITOR_DATA_TTL_MS && vd.isNotEmpty()
                } == true
                val visitorData = fetchYouTubeVisitorData(cleanId)
                currentCoroutineContext().ensureActive()

                val firstAttempt = tryYouTubeAudioPlayerLadder(cleanId, visitorData)
                outcome = firstAttempt.first
                var nextVisitor = firstAttempt.second
                if (outcome.networkBlocked) {
                    AudioStreamBalancer.recordBotBlocked(AudioStreamSource.YOUTUBE, reason = outcome.errorMessage)
                    // Fresh-session retry: present a new session (fresh visitorData, new sockets, rotated address).
                    FreshSessionNetwork.rotateSourceAddress()
                    val freshVisitor = fetchYouTubeVisitorData(cleanId, forceFresh = true).ifEmpty { visitorData }
                    val (freshOutcome, freshVisitorOut) = tryYouTubeAudioPlayerLadder(cleanId, freshVisitor)
                    if (freshOutcome.stream != null) {
                        outcome = freshOutcome
                        nextVisitor = freshVisitorOut
                    } else if (freshOutcome.networkBlocked) {
                        outcome = freshOutcome
                    }
                } else if (outcome.stream == null && hadCachedVisitor) {
                    val freshVisitor = fetchYouTubeVisitorData(cleanId, forceFresh = true)
                    if (freshVisitor.isNotEmpty() && freshVisitor != visitorData) {
                        val (retryOutcome, retryVisitor) = tryYouTubeAudioPlayerLadder(cleanId, freshVisitor)
                        if (retryOutcome.stream != null) {
                            outcome = retryOutcome
                            nextVisitor = retryVisitor
                        } else if (retryOutcome.networkBlocked) {
                            outcome = retryOutcome
                            AudioStreamBalancer.recordBotBlocked(AudioStreamSource.YOUTUBE, reason = retryOutcome.errorMessage)
                        }
                    }
                }
                val firstStream = outcome.stream
                if (firstStream != null) {
                    AudioStreamBalancer.recordSuccess(AudioStreamSource.YOUTUBE)
                    var resolvedStream = firstStream
                    var refused = isLateRangeRefused(resolvedStream)
                    if (refused) {
                        // googlevideo cuts this visitor's replies after about a minute of media:
                        // drop it and mint again with fresh visitors.
                        cachedVisitorData = null
                        for (attempt in 1..LATE_PROBE_FRESH_VISITORS) {
                            currentCoroutineContext().ensureActive()
                            val freshVisitor = fetchYouTubeVisitorData(cleanId, forceFresh = true)
                            if (freshVisitor.isEmpty()) break
                            val (retryOutcome, retryVisitor) = tryYouTubeAudioPlayerLadder(cleanId, freshVisitor)
                            val retryStream = retryOutcome.stream ?: break
                            outcome = retryOutcome
                            nextVisitor = retryVisitor
                            resolvedStream = retryStream
                            refused = isLateRangeRefused(retryStream)
                            if (!refused) break
                        }
                    }
                    if (!refused) {
                        if (nextVisitor.isNotEmpty()) cachedVisitorData = System.currentTimeMillis() to nextVisitor
                        resolvedAudioCache.put(cleanId, resolvedStream)
                    } else {
                        // The sw.js_data fallback caches even fresh visitors: drop the cut one.
                        cachedVisitorData = null
                    }
                    return@withTimeoutOrNull outcome
                }
            } else if (AudioStreamBalancer.isYouTubeBotBlocked()) {
                outcome = AudioStreamResolveOutcome(
                    stream = null,
                    errorMessage = "YouTube is blocking streaming from this network (bot check).",
                    networkBlocked = true,
                )
            }

            // Fallback through the configured Home Relay via engine discover.watch HRPC.
            val homeRelayAllowed = AudioStreamSource.HOME_RELAY !in excludeSources &&
                AudioStreamBalancer.isAvailable(AudioStreamSource.HOME_RELAY)
            if (homeRelayAllowed) {
                currentCoroutineContext().ensureActive()
                val preferRelayOnly = outcome.networkBlocked || AudioStreamBalancer.isYouTubeBotBlocked()
                val engineStream = resolveYouTubeAudioViaEngineWatch(cleanId, preferHomeRelay = preferRelayOnly)
                if (engineStream != null) {
                    AudioStreamBalancer.recordSuccess(AudioStreamSource.HOME_RELAY)
                    resolvedAudioCache.put(cleanId, engineStream)
                    return@withTimeoutOrNull AudioStreamResolveOutcome(stream = engineStream)
                } else if (preferRelayOnly) {
                    AudioStreamBalancer.recordFailure(AudioStreamSource.HOME_RELAY, reason = "Home Relay unavailable")
                }
            }

            if (!outcome.errorMessage.isNullOrBlank()) {
                logDiscoverWarn("YouTube audio resolve refused for $cleanId: ${outcome.errorMessage}")
            }
            outcome
        } ?: AudioStreamResolveOutcome()
    }

    suspend fun warmYouTubeVisitorData(): String = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta) return@withContext ""
        fetchYouTubeVisitorData(videoId = "")
    }

    fun clearVisitorDataCacheForTesting() {
        cachedVisitorData = null
        swVisitorDataInFlight.getAndSet(null)?.cancel()
    }

    private suspend fun fetchYouTubeVisitorIdFromEndpoint(): String {
        val visionProfile = ytAudioClientLadder.first()
        val body = httpPostText(
            url = "https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false",
            body = JSONObject().put("context", buildYtClientContext(visionProfile)).toString(),
            headers = buildYtClientHeaders(visionProfile),
            connectTimeoutMs = VISITOR_DATA_CONNECT_TIMEOUT_MS,
            readTimeoutMs = VISITOR_DATA_READ_TIMEOUT_MS,
        ) ?: return ""
        return runCatching {
            JSONObject(body).optJSONObject("responseContext")?.optString("visitorData").orEmpty().trim()
        }.getOrDefault("")
    }

    private suspend fun fetchYouTubeVisitorData(videoId: String, forceFresh: Boolean = false): String {
        val now = System.currentTimeMillis()
        if (!forceFresh) {
            cachedVisitorData?.let { (ts, vd) ->
                if (now - ts < VISITOR_DATA_TTL_MS && vd.isNotEmpty()) return vd
            }
        }
        val fromVisitorId = fetchYouTubeVisitorIdFromEndpoint()
        if (fromVisitorId.isNotEmpty()) {
            if (!forceFresh) cachedVisitorData = System.currentTimeMillis() to fromVisitorId
            return fromVisitorId
        }
        val fromSw = fetchSwVisitorDataDeduplicated()
        if (fromSw.isNotEmpty()) return fromSw
        if (videoId.isBlank()) return ""
        currentCoroutineContext().ensureActive()
        val watchHtml = httpGetText(
            url = "https://www.youtube.com/watch?v=$videoId&bpctr=9999999999&has_verified=1",
            headers = mapOf(
                "User-Agent" to ExternalDiscoveryApi.USER_AGENT,
                "Accept-Language" to "en-US,en;q=0.9",
                "Cookie" to YT_CONSENT_COOKIE,
            ),
            connectTimeoutMs = VISITOR_DATA_CONNECT_TIMEOUT_MS,
            readTimeoutMs = VISITOR_DATA_READ_TIMEOUT_MS,
        )
        val fromWatch = watchHtml?.let { extractVisitorData(it) }.orEmpty()
        if (fromWatch.isNotEmpty() && !forceFresh) {
            cachedVisitorData = System.currentTimeMillis() to fromWatch
        }
        return fromWatch
    }

    private suspend fun fetchSwVisitorDataDeduplicated(): String {
        val mine = CompletableDeferred<String>()
        if (!swVisitorDataInFlight.compareAndSet(null, mine)) {
            val existing = swVisitorDataInFlight.get()
            if (existing != null) {
                return try {
                    existing.await()
                } catch (e: CancellationException) {
                    currentCoroutineContext().ensureActive()
                    ""
                }
            }
        }
        var result = ""
        try {
            val sw = httpGetText(
                url = "https://www.youtube.com/sw.js_data",
                headers = mapOf("User-Agent" to ExternalDiscoveryApi.USER_AGENT),
                connectTimeoutMs = VISITOR_DATA_CONNECT_TIMEOUT_MS,
                readTimeoutMs = VISITOR_DATA_READ_TIMEOUT_MS,
            )
            result = sw?.let { extractSwVisitorData(it) }.orEmpty()
            if (result.isNotEmpty()) cachedVisitorData = System.currentTimeMillis() to result
            mine.complete(result)
            return result
        } catch (e: CancellationException) {
            mine.cancel(e)
            throw e
        } catch (_: Exception) {
            mine.complete("")
            return ""
        } finally {
            swVisitorDataInFlight.compareAndSet(mine, null)
        }
    }

    fun extractSwVisitorData(body: String): String =
        SW_VISITOR_DATA_RE.find(body)?.groupValues?.getOrNull(1)?.trim().orEmpty()

    fun extractVisitorData(html: String): String =
        VISITOR_DATA_RE.find(html)?.groupValues?.getOrNull(1)?.trim().orEmpty()

    fun parseDiscoverAudioOutcome(json: JSONObject, fallbackVideoId: String = ""): AudioStreamResolveOutcome {
        val streamUrl = json.optString("streamUrl").trim()
        val networkBlocked = json.optBoolean("networkBlocked", false)
        val errMsg = json.optString("error").trim().takeIf { it.isNotEmpty() }
        if (networkBlocked) AudioStreamBalancer.recordBotBlocked(AudioStreamSource.YOUTUBE, reason = errMsg)
        if (streamUrl.startsWith("http://", ignoreCase = true) ||
            streamUrl.startsWith("https://", ignoreCase = true)
        ) {
            val sourceId = json.optString("source").trim().ifEmpty { AudioStreamSource.YOUTUBE.id }
            AudioStreamSource.fromId(sourceId)?.let { AudioStreamBalancer.recordSuccess(it) }
            val resolvedVid = json.optString("videoId").trim().ifEmpty { fallbackVideoId }
            val isHls = json.optBoolean("isHls", false)
            val resolvedWatchUrl = json.optString("watchUrl").trim().ifEmpty {
                when {
                    resolvedVid.isNotEmpty() -> "https://www.youtube.com/watch?v=$resolvedVid"
                    !isHls -> streamUrl
                    else -> ""
                }
            }
            val explicitContentType = json.optString("contentType").trim()
            val resolved = ResolvedAudioStream(
                videoId = resolvedVid,
                streamUrl = streamUrl,
                durationMs = json.optLong("durationMs", 0L).coerceAtLeast(0L),
                userAgent = json.optString("userAgent").trim(),
                watchUrl = resolvedWatchUrl,
                source = sourceId,
                isHls = isHls,
                contentType = explicitContentType.ifEmpty { "audio/mp4" },
                contentLength = if (explicitContentType.isNotEmpty()) {
                    json.optLong("contentLength", -1L).takeIf { it > 0L } ?: -1L
                } else {
                    -1L
                },
            )
            return AudioStreamResolveOutcome(stream = resolved)
        }
        return AudioStreamResolveOutcome(stream = null, errorMessage = errMsg, networkBlocked = networkBlocked)
    }

    suspend fun raceFirstAudioStream(
        tasks: List<suspend () -> ResolvedAudioStream?>,
    ): ResolvedAudioStream? {
        if (tasks.isEmpty()) return null
        if (tasks.size == 1) return runCatching { tasks[0]() }.getOrNull()
        return coroutineScope {
            val channel = Channel<ResolvedAudioStream?>(tasks.size)
            val jobs = tasks.map { task ->
                launch(Dispatchers.IO) {
                    val result = try {
                        task()
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: Exception) {
                        null
                    }
                    channel.trySend(result)
                }
            }
            var winner: ResolvedAudioStream? = null
            try {
                for (i in 0 until tasks.size) {
                    val item = channel.receive()
                    if (item != null) {
                        winner = item
                        break
                    }
                }
            } finally {
                jobs.forEach { it.cancel() }
                channel.close()
            }
            winner
        }
    }

    /**
     * Audio resolver with automatic bot-check circuit breaking. It plays only authentic YouTube audio:
     * 1. Primary path: Rust `peartube-native` + `ubit` (`discover.audio` HRPC).
     * 2. Fallback path (when the engine has no `discover.audio`): direct YouTube, then the configured
     *    Home Relay. A metadata-only track first resolves to a strongly matching YouTube video.
     */
    suspend fun resolveBestAudioStreamOutcome(
        videoId: String = "",
        artist: String = "",
        title: String = "",
        expectedDurationSec: Int = 0,
        excludeSources: Set<AudioStreamSource> = emptySet(),
    ): AudioStreamResolveOutcome = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta) return@withContext AudioStreamResolveOutcome()
        val cleanVid = videoId.trim()
        val cleanArtist = artist.trim()
        val cleanTitle = title.trim()
        if (cleanVid.isEmpty() && cleanArtist.isEmpty() && cleanTitle.isEmpty()) {
            return@withContext AudioStreamResolveOutcome()
        }

        val cacheKey = cleanVid.ifEmpty {
            "${cleanArtist.lowercase(Locale.ROOT)}|${cleanTitle.lowercase(Locale.ROOT)}"
        }
        cachedAudioStream(cacheKey, excludeSources)?.let { return@withContext AudioStreamResolveOutcome(stream = it) }

        // Primary unified path: delegate to `peartube-native` (`discover.audio` over HRPC).
        if (DiscoveryMetaCache.hasEngineEndpoint()) {
            val engineJson = DiscoveryMetaCache.localMetaClient.discoverAudio(
                videoId = cleanVid,
                artist = cleanArtist,
                title = cleanTitle,
                durationSec = expectedDurationSec,
                // Engines older than peartube-native #114 still race these text searches unless excluded.
                excludeSources = (excludeSources + TEXT_SEARCH_AUDIO_SOURCES).mapTo(HashSet()) { it.id },
                preferWebm = true,
            ).getOrNull()
            if (engineJson != null) {
                val engineOutcome = parseDiscoverAudioOutcome(engineJson, fallbackVideoId = cleanVid)
                val engineStream = engineOutcome.stream
                if (engineStream != null) {
                    resolvedAudioCache.put(cacheKey, engineStream)
                    return@withContext engineOutcome
                }
                if (!engineOutcome.errorMessage.isNullOrBlank()) return@withContext engineOutcome
            }
        }

        var lastOutcome = AudioStreamResolveOutcome()
        var winner: ResolvedAudioStream? = null
        val ytOrRelayEligible = (AudioStreamSource.YOUTUBE !in excludeSources &&
            AudioStreamBalancer.isAvailable(AudioStreamSource.YOUTUBE)) ||
            (AudioStreamSource.HOME_RELAY !in excludeSources &&
                AudioStreamBalancer.isAvailable(AudioStreamSource.HOME_RELAY))
        if (ytOrRelayEligible) {
            val resolvedVid = cleanVid.ifEmpty {
                findMatchingYouTubeVideoId(cleanArtist, cleanTitle, expectedDurationSec)
            }
            if (resolvedVid.isNotEmpty()) {
                currentCoroutineContext().ensureActive()
                val ytOutcome = resolveYouTubeAudioStreamOutcome(videoId = resolvedVid, excludeSources = excludeSources)
                if (ytOutcome.stream != null) winner = ytOutcome.stream else lastOutcome = ytOutcome
            }
        } else if (AudioStreamBalancer.isYouTubeBotBlocked()) {
            lastOutcome = AudioStreamResolveOutcome(
                stream = null,
                errorMessage = "YouTube is blocking streaming from this network (bot check).",
                networkBlocked = true,
            )
        }

        if (winner != null) {
            AudioStreamSource.fromId(winner.source)?.let { AudioStreamBalancer.recordSuccess(it) }
            resolvedAudioCache.put(cacheKey, winner)
            return@withContext AudioStreamResolveOutcome(stream = winner)
        }

        val finalMessage = when {
            lastOutcome.networkBlocked || AudioStreamBalancer.isYouTubeBotBlocked() ->
                "YouTube is bot-checking this network and no Home Relay stream is available — try Find Lossless on Soulseek."
            cleanVid.isEmpty() ->
                "Not available to stream right now — try Find Lossless on Soulseek."
            !lastOutcome.errorMessage.isNullOrBlank() ->
                lastOutcome.errorMessage
            else ->
                "Track stream is not available right now — try Find Lossless on Soulseek."
        }
        AudioStreamResolveOutcome(
            stream = null,
            errorMessage = finalMessage,
            networkBlocked = lastOutcome.networkBlocked,
        )
    }

    private suspend fun findMatchingYouTubeVideoId(
        cleanArtist: String,
        cleanTitle: String,
        expectedDurationSec: Int,
    ): String {
        val cleanedTitle = TrackMatchVerifier.cleanTitleForQuery(cleanTitle).ifBlank { cleanTitle }
        val baseQuery = listOf(cleanArtist, cleanedTitle).filter { it.isNotEmpty() }.joinToString(" ")
        if (baseQuery.length < 2) return ""
        val ytmSongs = ExternalDiscoveryApi.searchYouTubeMusic(baseQuery, skipLocalMeta = true).songs
        currentCoroutineContext().ensureActive()
        val ytmPick = ytmSongs.firstOrNull { song ->
            song.videoId.isNotBlank() && TrackMatchVerifier.isStrongMatch(
                targetArtist = cleanArtist,
                targetTitle = cleanTitle,
                candArtist = song.artist,
                candTitle = song.title,
                candDurationSec = song.durationSecs,
                expectedDurationSec = expectedDurationSec,
            )
        }
        if (ytmPick != null) return ytmPick.videoId

        val candidates = ExternalDiscoveryApi.discoverYouTubeVideos("$baseQuery official audio").ifEmpty {
            currentCoroutineContext().ensureActive()
            ExternalDiscoveryApi.discoverYouTubeVideos(baseQuery)
        }
        return candidates.firstOrNull { cand ->
            cand.videoId.isNotBlank() && TrackMatchVerifier.isStrongMatch(
                targetArtist = cleanArtist,
                targetTitle = cleanTitle,
                candArtist = cand.channelName,
                candTitle = cand.title,
                candDurationSec = parseDurationTextSeconds(cand.durationText) ?: 0,
                expectedDurationSec = expectedDurationSec,
            )
        }?.videoId.orEmpty()
    }

    fun parseBandcampTralbumStream(
        pageHtml: String,
        targetArtist: String,
        targetTitle: String,
        expectedDurationSec: Int = 0,
        pageUrl: String = "",
        fallbackVideoId: String = "",
    ): ResolvedAudioStream? {
        val encodedJson = BANDCAMP_TRALBUM_RE.find(pageHtml)?.groupValues?.getOrNull(1)?.trim().orEmpty()
        if (encodedJson.isEmpty()) return null
        val root = runCatching { JSONObject(unescapeHtmlEntities(encodedJson)) }.getOrNull() ?: return null
        // optString turns a JSON null into "null"; read the artist names as strings only.
        val artistName = (root.opt("artist") as? String).orEmpty().trim()
        val trackInfo = root.optJSONArray("trackinfo") ?: return null
        val remixerNamedTokens = TrackMatchVerifier.meaningfulTokens(targetTitle).toSet()

        for (i in 0 until trackInfo.length()) {
            val item = trackInfo.optJSONObject(i) ?: continue
            val candTitle = item.optString("title").trim()
            val ownArtist = (item.opt("artist") as? String)?.trim()?.takeIf { it.isNotEmpty() }
            val durSec = item.optDouble("duration", 0.0).toInt().coerceAtLeast(0)
            val fileObj = item.optJSONObject("file") ?: continue
            val rawUrl = ((fileObj.opt("mp3-128") as? String)
                ?: fileObj.keys().asSequence().firstNotNullOfOrNull { fileObj.opt(it) as? String })
                .orEmpty()
                .trim()
            if (rawUrl.isEmpty()) continue
            fun matches(candArtist: String) = TrackMatchVerifier.isStrongMatch(
                targetArtist = targetArtist,
                targetTitle = targetTitle,
                candArtist = candArtist,
                candTitle = candTitle,
                candDurationSec = durSec,
                expectedDurationSec = expectedDurationSec,
                strictArtistField = true,
            )
            val remixerNamed = ownArtist != null && TrackMatchVerifier.meaningfulTokens(ownArtist).let { toks ->
                toks.isNotEmpty() && toks.all { it in remixerNamedTokens }
            }
            if (!(matches(ownArtist ?: artistName) || (remixerNamed && matches(artistName)))) continue
            val streamUrl = when {
                rawUrl.startsWith("//") -> "https:$rawUrl"
                rawUrl.startsWith("https://") -> rawUrl
                else -> continue
            }
            return ResolvedAudioStream(
                videoId = fallbackVideoId,
                streamUrl = streamUrl,
                durationMs = (item.optDouble("duration", 0.0) * 1000.0).toLong().coerceAtLeast(0L),
                userAgent = ExternalDiscoveryApi.USER_AGENT,
                watchUrl = pageUrl.ifBlank {
                    if (fallbackVideoId.isNotBlank()) "https://www.youtube.com/watch?v=$fallbackVideoId" else ""
                },
                source = AudioStreamSource.BANDCAMP.id,
                isHls = false,
                contentType = "audio/mpeg",
            )
        }
        return null
    }

    private fun unescapeHtmlEntities(raw: String): String {
        if (!raw.contains('&')) return raw
        return raw
            .replace("&quot;", "\"")
            .replace("&#34;", "\"")
            .replace("&apos;", "'")
            .replace("&#39;", "'")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&")
    }

    fun parseYouTubeAudioStreamOutcome(
        body: String,
        videoId: String,
        userAgent: String = YT_VISIONOS_USER_AGENT,
    ): AudioStreamResolveOutcome {
        return try {
            val root = JSONObject(body)
            val playability = root.optJSONObject("playabilityStatus")
            val status = playability?.optString("status").orEmpty().trim()
            if (status != "OK") {
                val reason = playability?.optString("reason").orEmpty().trim()
                val isBotCheck = reason.contains("not a bot", ignoreCase = true)
                val message = when {
                    isBotCheck ->
                        "YouTube is blocking streaming from this network (bot check). Switch VPN or network, or play from your library."
                    status == "LOGIN_REQUIRED" && reason.isNotBlank() ->
                        "YouTube refused this track ($reason)."
                    status == "LOGIN_REQUIRED" ->
                        "YouTube requires sign-in for this track."
                    reason.isNotBlank() ->
                        "YouTube could not play this track: $reason"
                    else -> null
                }
                return AudioStreamResolveOutcome(stream = null, errorMessage = message, networkBlocked = isBotCheck)
            }
            val streamingData = root.optJSONObject("streamingData") ?: return AudioStreamResolveOutcome()
            val best = pickYouTubeAudio(youTubeAudioCandidates(streamingData)) ?: return AudioStreamResolveOutcome()
            val fallbackDurMs = root.optJSONObject("videoDetails")
                ?.optString("lengthSeconds")
                ?.toLongOrNull()
                ?.takeIf { it > 0L }
                ?.times(1000L)
                ?: 0L
            AudioStreamResolveOutcome(
                stream = ResolvedAudioStream(
                    videoId = videoId,
                    streamUrl = best.url,
                    durationMs = if (best.durationMs > 0L) best.durationMs else fallbackDurMs,
                    userAgent = userAgent,
                    watchUrl = "https://www.youtube.com/watch?v=$videoId",
                    contentType = best.contentType,
                    contentLength = best.contentLength,
                    youTubeFormat = best.formatId,
                ),
            )
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            AudioStreamResolveOutcome()
        }
    }

    private fun parseDurationTextSeconds(raw: String): Int? {
        val parts = raw.trim().split(':')
        if (parts.size < 2 || parts.size > 3) return null
        var total = 0
        for (part in parts) {
            val n = part.trim().toIntOrNull() ?: return null
            if (n < 0) return null
            total = total * 60 + n
        }
        return total
    }

    private fun checkHttpAllowed(url: String): Boolean {
        if (!ExternalImageCache.isLoopbackUrl(url)) {
            if (DiscoveryMetaCache.failClosedMeta) return false
            DiscoveryMetaCache.clearnetRequestHook?.invoke(url)
        }
        return true
    }

    private fun readLimitedUtf8(stream: InputStream, isCancelled: () -> Boolean): String? =
        stream.bufferedReader(Charsets.UTF_8).use { reader ->
            val sb = StringBuilder()
            val buf = CharArray(8192)
            var total = 0
            while (!isCancelled()) {
                val n = reader.read(buf)
                if (n < 0) break
                total += n
                if (total > 2_500_000) break
                sb.append(buf, 0, n)
            }
            if (isCancelled()) null else sb.toString()
        }

    suspend fun httpPostText(
        url: String,
        body: String,
        headers: Map<String, String>,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String? = executeHttpText(
        method = "POST",
        url = url,
        headers = headers,
        body = body,
        connectTimeoutMs = connectTimeoutMs,
        readTimeoutMs = readTimeoutMs,
        maxRedirects = 0,
    )

    suspend fun httpGetText(
        url: String,
        headers: Map<String, String>,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String? = executeHttpText(
        method = "GET",
        url = url,
        headers = headers,
        body = null,
        connectTimeoutMs = connectTimeoutMs,
        readTimeoutMs = readTimeoutMs,
        maxRedirects = 3,
    )

    private suspend fun executeHttpText(
        method: String,
        url: String,
        headers: Map<String, String>,
        body: String?,
        connectTimeoutMs: Int,
        readTimeoutMs: Int,
        maxRedirects: Int,
    ): String? {
        if (!checkHttpAllowed(url)) return null
        currentCoroutineContext().ensureActive()
        val isPost = body != null
        return executeCancellableHttp { activeConn, isCancelled ->
            var currentUrl = url
            for (hop in 0..maxRedirects) {
                if (isCancelled()) return@executeCancellableHttp null
                var conn: HttpURLConnection? = null
                try {
                    conn = FreshSessionNetwork.openFreshSessionConnection(URL(currentUrl)).apply {
                        requestMethod = method
                        connectTimeout = connectTimeoutMs.coerceAtLeast(1)
                        readTimeout = readTimeoutMs.coerceAtLeast(1)
                        instanceFollowRedirects = isPost
                        if (isPost) doOutput = true
                        setRequestProperty("User-Agent", ExternalDiscoveryApi.USER_AGENT)
                        headers.forEach { (k, v) -> setRequestProperty(k, v) }
                    }
                    activeConn.set(conn)
                    if (isCancelled()) return@executeCancellableHttp null
                    if (body != null) {
                        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                    }
                    val code = conn.responseCode
                    if (!isPost && (code == 301 || code == 302 || code == 303 || code == 307 || code == 308)) {
                        val loc = conn.getHeaderField("Location")?.trim().orEmpty()
                        if (loc.isEmpty() || hop == maxRedirects) return@executeCancellableHttp null
                        val next = runCatching { URL(URL(currentUrl), loc).toString() }.getOrNull()
                            ?: return@executeCancellableHttp null
                        if (!next.startsWith("https://", ignoreCase = true)) return@executeCancellableHttp null
                        currentUrl = next
                        continue
                    }
                    if (code !in 200..299) {
                        logDiscoverWarn("$method $currentUrl -> HTTP $code")
                        return@executeCancellableHttp null
                    }
                    return@executeCancellableHttp readLimitedUtf8(conn.inputStream, isCancelled)
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    if (!isCancelled()) logDiscoverWarn("$method $currentUrl failed: ${e.javaClass.simpleName}: ${e.message}")
                    return@executeCancellableHttp null
                } finally {
                    activeConn.compareAndSet(conn, null)
                    runDiscoverQuietly("$method disconnect") { conn?.disconnect() }
                }
            }
            null
        }
    }

    private suspend fun executeCancellableHttp(
        block: (activeConn: AtomicReference<HttpURLConnection?>, isCancelled: () -> Boolean) -> String?,
    ): String? = suspendCancellableCoroutine { cont ->
        val cancelled = AtomicBoolean(false)
        val resumed = AtomicBoolean(false)
        val activeConn = AtomicReference<HttpURLConnection?>(null)
        val future = try {
            httpExecutor.submit {
                if (cancelled.get()) {
                    if (resumed.compareAndSet(false, true) && cont.isActive) cont.resume(null)
                    return@submit
                }
                var result: String? = null
                try {
                    result = block(activeConn) { cancelled.get() || Thread.currentThread().isInterrupted }
                } catch (e: Throwable) {
                    if (e is CancellationException) throw e
                    result = null
                } finally {
                    if (resumed.compareAndSet(false, true) && cont.isActive) cont.resume(result)
                }
            }
        } catch (_: Exception) {
            if (resumed.compareAndSet(false, true) && cont.isActive) cont.resume(null)
            return@suspendCancellableCoroutine
        }
        cont.invokeOnCancellation {
            cancelled.set(true)
            resumed.set(true)
            activeConn.getAndSet(null)?.let { conn -> runDiscoverQuietly("cancel disconnect") { conn.disconnect() } }
            future.cancel(true)
        }
    }
}
