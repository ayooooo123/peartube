package com.peartube.receiver

import android.content.Context
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import com.peartube.app.ThumbHash
import com.peartube.app.extractImdbId
import com.peartube.app.imdbHeroBackdropUrl
import com.peartube.app.imdbLogoUrl
import com.peartube.app.imdbPosterUrl
import com.peartube.app.titleArtUrl
import com.peartube.shared.ActiveEngineBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import java.net.URI
import java.util.Locale

/**
 * TV artwork helper bridging [ExternalImageCache] (3-hop manual HTTP->HTTPS redirect handling
 * for `/v1/poster/:tt` -> `images.metahub.space`, domain allowlisting, and fail-closed privacy)
 * and [ThumbHash] fallback placeholders.
 */
object TvImageCache {
    const val POSTER_MAX_W = 320
    const val POSTER_MAX_H = 480
    const val THUMB_16_9_MAX_W = 560
    const val THUMB_16_9_MAX_H = 315
    const val WIDE_CARD_MAX_W = 720
    const val WIDE_CARD_MAX_H = 405
    const val BACKDROP_MAX_W = 1280
    const val BACKDROP_MAX_H = 720
    const val LOGO_MAX_W = 640
    const val LOGO_MAX_H = 240

    fun init(context: Context) {
        ExternalImageCache.init(context)
    }

    fun resolveLoopbackImageUrl(rawUrl: String?, apiUrl: String?): String {
        val clean = rawUrl?.trim().orEmpty()
        if (clean.isEmpty()) return ""
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        if (clean.startsWith("http://", ignoreCase = true) || clean.startsWith("https://", ignoreCase = true)) {
            if (base.isNotEmpty() && isStaleLoopbackUrl(clean)) {
                val pathStart = clean.indexOf('/', startIndex = clean.indexOf("://") + 3)
                if (pathStart >= 0) {
                    return "$base${clean.substring(pathStart)}"
                }
            }
            return clean
        }
        if (base.isEmpty()) return clean
        return if (clean.startsWith("/")) "$base$clean" else "$base/$clean"
    }

    /** Whether an image can fill an open 16:9 card. The backdrop route answers with a poster when a title has no wide art. */
    fun isWideArt(width: Int, height: Int): Boolean = height > 0 && width >= height * 1.3f

    private val YT_VIDEO_ID_RE = Regex("^[A-Za-z0-9_-]{11}$")

    internal fun isStaleLoopbackUrl(url: String): Boolean {
        val afterScheme = url.substringAfter("://", "")
        val hostPort = afterScheme.substringBefore('/').lowercase(Locale.ROOT)
        return hostPort.startsWith("127.0.0.1:") ||
            hostPort.startsWith("localhost:") ||
            hostPort.startsWith("[::1]:") ||
            hostPort == "peartube.ipc"
    }

    internal fun extractYouTubeVideoId(externalUrl: String?): String? {
        val clean = externalUrl?.trim().orEmpty()
        if (clean.isEmpty()) return null
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null
        val host = uri.host?.lowercase(Locale.ROOT).orEmpty().removePrefix("www.")
        val path = uri.path.orEmpty().trim('/')
        val candidate = when {
            host == "youtu.be" -> path.substringBefore('/')
            host == "youtube.com" || host == "m.youtube.com" || host == "music.youtube.com" -> when {
                path == "watch" -> uri.rawQuery.orEmpty()
                    .split('&')
                    .firstOrNull { it.startsWith("v=") }
                    ?.removePrefix("v=")
                    ?.substringBefore('&')
                    .orEmpty()
                path.startsWith("shorts/") -> path.removePrefix("shorts/").substringBefore('/')
                path.startsWith("live/") -> path.removePrefix("live/").substringBefore('/')
                path.startsWith("embed/") -> path.removePrefix("embed/").substringBefore('/')
                else -> ""
            }
            else -> ""
        }
        return candidate.takeIf { YT_VIDEO_ID_RE.matches(it) }
    }

    /**
     * Allowlisted clearnet YouTube thumbnail fallback for persisted Recently Watched external videos
     * whose ephemeral `/v1/discover/thumb/<token>` mapping was wiped when the engine restarted.
     */
    fun youtubeThumbnailFallbackUrl(externalUrl: String?): String {
        val videoId = extractYouTubeVideoId(externalUrl) ?: return ""
        return "https://i.ytimg.com/vi/$videoId/hqdefault.jpg"
    }

    /**
     * Resolves `(primaryUrl, fallbackUrl)` for a Recently Watched card so cards recover when an
     * ephemeral `/v1/discover/thumb/<token>` expires after restart or a title lacks backdrop art.
     * In fail-closed mode, clearnet URLs are never returned.
     */
    fun resolveRecentWatchImageUrls(
        item: TvRecentWatchItem,
        apiUrl: String?,
        failClosed: Boolean,
    ): Pair<String, String> {
        val rawExtThumb = if (item.thumbnailUrl.isNotBlank()) {
            val resolved = resolveLoopbackImageUrl(item.thumbnailUrl, apiUrl)
            if (item.imdbId.isNotBlank()) titleArtUrl(resolved, "backdrop", item.imdbId) else resolved
        } else {
            ""
        }
        val extThumb = rawExtThumb.takeIf { !failClosed || ExternalImageCache.isLoopbackUrl(it) }.orEmpty()
        val backdrop = if (item.imdbId.isNotBlank()) {
            resolveBackdropUrl(item.backdropUrl, item.imdbId, apiUrl, failClosed)
        } else {
            ""
        }
        val poster = if (item.imdbId.isNotBlank()) {
            resolvePosterUrl(null, item.imdbId, apiUrl, failClosed)
        } else {
            ""
        }
        val ytFallback = if (!failClosed) youtubeThumbnailFallbackUrl(item.externalUrl) else ""
        val primary = extThumb.ifBlank { backdrop }.ifBlank { poster }.ifBlank { ytFallback }
        val fallback = when {
            extThumb.isNotBlank() -> backdrop.ifBlank { poster }.ifBlank { ytFallback }
            backdrop.isNotBlank() -> poster
            else -> ""
        }.takeUnless { it == primary }.orEmpty()
        return primary to fallback
    }

    /**
     * Resolves `(backdropUrl, fallbackPosterUrl)` for hero stages and Watch History full-bleed backdrops.
     */
    fun resolveRecentWatchBackdropUrls(
        item: TvRecentWatchItem,
        apiUrl: String?,
        failClosed: Boolean,
    ): Pair<String, String> {
        val (cardPrimary, cardFallback) = resolveRecentWatchImageUrls(item, apiUrl, failClosed)
        if (item.imdbId.isBlank()) return cardPrimary to cardFallback
        val backdrop = resolveBackdropUrl(item.backdropUrl, item.imdbId, apiUrl, failClosed)
        val poster = resolvePosterUrl(null, item.imdbId, apiUrl, failClosed)
        val primary = backdrop.ifBlank { cardPrimary }
        val fallback = cardPrimary.takeIf { it.isNotBlank() && it != primary }
            ?: poster.takeIf { it.isNotBlank() && it != primary }
            ?: cardFallback.takeIf { it.isNotBlank() && it != primary }
            ?: ""
        return primary to fallback
    }

    /**
     * Pre-rebase loopback URLs persisted on [item] so [ExternalImageCache] can recover and migrate
     * pre-upgrade raw-origin disk cache files after rebasing onto `http://peartube.ipc` or a new port.
     * Handles both absolute loopback URLs and relative `/v1/...` watch paths returned by the engine.
     */
    fun legacyLoopbackUrlsFor(
        item: TvRecentWatchItem,
        legacyOrigins: List<String> = ExternalImageCache.knownLegacyLoopbackOrigins(),
    ): List<String> {
        val out = LinkedHashSet<String>()
        for (raw in listOf(item.thumbnailUrl.trim(), item.backdropUrl.trim())) {
            if (raw.isEmpty()) continue
            when {
                ExternalImageCache.isLoopbackUrl(raw) -> out.add(raw)
                raw.startsWith("/") -> {
                    for (origin in legacyOrigins) {
                        val base = origin.trim().trimEnd('/')
                        if (base.isNotEmpty() && ExternalImageCache.isLoopbackUrl(base)) {
                            out.add("$base$raw")
                        }
                    }
                }
            }
        }
        return out.toList()
    }

    /**
     * Loads [primaryUrl] (falling back to [fallbackUrl] on miss), and when a virtual `peartube.ipc`
     * artwork load runs before both [ActiveEngineBridge] and the peer API are ready, waits on
     * [ActiveEngineBridge.epoch] and automatically retries once the peer can serve `/v1/...` art —
     * even if a cold-start fallback or clearnet stand-in was shown in the meantime.
     */
    internal suspend fun loadImageResolvingBridgeAttach(
        primaryUrl: String,
        fallbackUrl: String = "",
        legacyCacheUrls: List<String> = emptyList(),
        maxWidthPx: Int = POSTER_MAX_W,
        maxHeightPx: Int = POSTER_MAX_H,
        opaque: Boolean = true,
        loader: (suspend (url: String, legacyUrls: List<String>) -> ImageBitmap?)? = null,
        onResult: (ImageBitmap?) -> Unit,
    ) {
        suspend fun fetchUrl(targetUrl: String): ImageBitmap? {
            if (targetUrl.isBlank()) return null
            if (loader != null) return loader.invoke(targetUrl, legacyCacheUrls)
            return ExternalImageCache.load(
                rawUrl = targetUrl,
                maxWidthPx = maxWidthPx,
                maxHeightPx = maxHeightPx,
                opaque = opaque,
                legacyCacheUrls = legacyCacheUrls,
            )
        }

        val epochBefore = ActiveEngineBridge.epoch.value
        val bridgeReadyBefore = ActiveEngineBridge.isBinaryApiReady()
        val primaryLoaded = fetchUrl(primaryUrl)
        val initial = primaryLoaded ?: if (fallbackUrl.isNotBlank() && fallbackUrl != primaryUrl) {
            fetchUrl(fallbackUrl)
        } else {
            null
        }
        onResult(initial)

        val primaryIsIpc = ExternalImageCache.isVirtualIpcUrl(primaryUrl)
        val fallbackIsIpc = ExternalImageCache.isVirtualIpcUrl(fallbackUrl)
        // Clearnet stand-ins stay out of ExternalImageCache's memory cache, whereas genuine local/disk/P2P
        // hits are cached under primaryUrl. Only skip retry when primaryUrl already resolved locally.
        val primaryResolvedLocally = primaryLoaded != null &&
            (!primaryIsIpc || ExternalImageCache.get(primaryUrl, maxWidthPx, maxHeightPx) != null)
        val shouldRetryPrimary = primaryIsIpc && !bridgeReadyBefore && !primaryResolvedLocally
        val shouldRetryFallback = initial == null && fallbackIsIpc && !bridgeReadyBefore
        if (!shouldRetryPrimary && !shouldRetryFallback) return

        if (!ActiveEngineBridge.isBinaryApiReady()) {
            ActiveEngineBridge.epoch.first { ActiveEngineBridge.isBinaryApiReady() }
        } else if (ActiveEngineBridge.epoch.value == epochBefore) {
            return
        }

        val retriedPrimary = if (shouldRetryPrimary) fetchUrl(primaryUrl) else null
        if (retriedPrimary != null) {
            onResult(retriedPrimary)
            return
        }
        if (initial == null && fallbackUrl.isNotBlank() && fallbackUrl != primaryUrl) {
            val retriedFallback = fetchUrl(fallbackUrl)
            if (retriedFallback != null) {
                onResult(retriedFallback)
            }
        }
    }

    fun resolvePosterUrl(
        rawUrl: String?,
        imdbOrId: String?,
        apiUrl: String?,
        failClosed: Boolean,
    ): String {
        // A catalog `/v1/art/<hash>` link becomes the title route, which falls back when this device lacks the hash.
        val explicit = titleArtUrl(resolveLoopbackImageUrl(rawUrl, apiUrl), "poster", imdbOrId)
        if (explicit.isNotEmpty() && (!failClosed || ExternalImageCache.isLoopbackUrl(explicit))) {
            return explicit
        }
        val tt = extractImdbId(imdbOrId) ?: return ""
        val cached = ExternalDiscoveryApi.cachedImdbPosterUrl(tt)
            ?.let { titleArtUrl(resolveLoopbackImageUrl(it, apiUrl), "poster", tt) }
            ?.takeIf { it.isNotEmpty() && (!failClosed || ExternalImageCache.isLoopbackUrl(it)) }
        if (!cached.isNullOrEmpty()) {
            return cached
        }
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        if (failClosed) {
            return if (base.isNotEmpty()) "$base/v1/poster/$tt" else ""
        }
        return if (base.isNotEmpty()) "$base/v1/poster/$tt" else imdbPosterUrl(tt).orEmpty()
    }

    fun resolveBackdropUrl(
        rawUrl: String?,
        imdbOrId: String?,
        apiUrl: String?,
        failClosed: Boolean,
    ): String {
        val explicit = titleArtUrl(resolveLoopbackImageUrl(rawUrl, apiUrl), "backdrop", imdbOrId)
        if (explicit.isNotEmpty() && (!failClosed || ExternalImageCache.isLoopbackUrl(explicit))) {
            return explicit
        }
        val tt = extractImdbId(imdbOrId) ?: return ""
        val cached = ExternalDiscoveryApi.cachedImdbBackdropUrl(tt)
            ?.let { titleArtUrl(resolveLoopbackImageUrl(it, apiUrl), "backdrop", tt) }
            ?.takeIf { it.isNotEmpty() && (!failClosed || ExternalImageCache.isLoopbackUrl(it)) }
        if (!cached.isNullOrEmpty()) {
            return cached
        }
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        if (failClosed) {
            return if (base.isNotEmpty()) "$base/v1/backdrop/$tt" else ""
        }
        return imdbHeroBackdropUrl(tt).orEmpty().ifBlank {
            if (base.isNotEmpty()) "$base/v1/backdrop/$tt" else ""
        }
    }

    fun resolveLogoUrl(
        imdbOrId: String?,
        apiUrl: String?,
        failClosed: Boolean,
    ): String {
        val tt = extractImdbId(imdbOrId) ?: return ""
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        if (failClosed) {
            return if (base.isNotEmpty()) "$base/v1/logo/$tt" else ""
        }
        return imdbLogoUrl(tt).orEmpty()
    }
}

@Composable
fun TvClearLogo(
    logoUrl: String,
    fallbackTitle: String,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
) {
    val metaEpoch by ExternalDiscoveryApi.localMetaEpoch.collectAsState()
    var image by remember(logoUrl, metaEpoch) {
        mutableStateOf<ImageBitmap?>(
            if (logoUrl.isNotBlank()) {
                ExternalImageCache.get(logoUrl, TvImageCache.LOGO_MAX_W, TvImageCache.LOGO_MAX_H)
            } else {
                null
            },
        )
    }
    LaunchedEffect(logoUrl, metaEpoch) {
        TvImageCache.loadImageResolvingBridgeAttach(
            primaryUrl = logoUrl,
            maxWidthPx = TvImageCache.LOGO_MAX_W,
            maxHeightPx = TvImageCache.LOGO_MAX_H,
            opaque = false,
        ) { loaded ->
            image = loaded
        }
    }
    val loaded = image
    if (loaded != null) {
        Image(
            bitmap = loaded,
            contentDescription = fallbackTitle,
            contentScale = ContentScale.Fit,
            alignment = Alignment.CenterStart,
            modifier = modifier
                .widthIn(max = if (compact) 300.dp else 380.dp)
                .heightIn(max = if (compact) 56.dp else 82.dp),
        )
    } else {
        Text(
            text = fallbackTitle,
            color = TvWhite,
            fontSize = if (compact) 30.sp else 38.sp,
            lineHeight = if (compact) 34.sp else 42.sp,
            letterSpacing = (-0.6).sp,
            fontWeight = FontWeight.ExtraBold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = modifier,
        )
    }
}

/**
 * The wide art for a card that opens, or null until it loads and when the title has none. It loads only while [load] is
 * true, from the backdrop URL that the page behind the focused card uses.
 */
@Composable
internal fun rememberTvWideArt(
    url: String,
    fallbackUrl: String,
    legacyCacheUrls: List<String>,
    load: Boolean,
): ImageBitmap? {
    val metaEpoch by ExternalDiscoveryApi.localMetaEpoch.collectAsState()
    var art by remember(url) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(url, fallbackUrl, legacyCacheUrls, metaEpoch, load) {
        if (!load || art != null || url.isBlank()) return@LaunchedEffect
        TvImageCache.loadImageResolvingBridgeAttach(
            primaryUrl = url,
            fallbackUrl = fallbackUrl,
            legacyCacheUrls = legacyCacheUrls,
            maxWidthPx = TvImageCache.WIDE_CARD_MAX_W,
            maxHeightPx = TvImageCache.WIDE_CARD_MAX_H,
        ) { loaded ->
            if (loaded != null && TvImageCache.isWideArt(loaded.width, loaded.height)) art = loaded
        }
    }
    return art
}

@Composable
fun TvPosterImage(
    url: String,
    fallbackTitle: String,
    monogram: String,
    seed: Long,
    modifier: Modifier = Modifier,
    thumbLookupKey: String = "",
    fallbackUrl: String = "",
    legacyCacheUrls: List<String> = emptyList(),
    contentScale: ContentScale = ContentScale.Crop,
    maxWidthPx: Int = TvImageCache.POSTER_MAX_W,
    maxHeightPx: Int = TvImageCache.POSTER_MAX_H,
    opaque: Boolean = true,
) {
    val metaEpoch by ExternalDiscoveryApi.localMetaEpoch.collectAsState()
    var image by remember(url, fallbackUrl, metaEpoch, maxWidthPx, maxHeightPx) {
        mutableStateOf<ImageBitmap?>(
            (if (url.isNotBlank()) ExternalImageCache.get(url, maxWidthPx, maxHeightPx) else null)
                ?: (if (fallbackUrl.isNotBlank() && fallbackUrl != url) ExternalImageCache.get(fallbackUrl, maxWidthPx, maxHeightPx) else null),
        )
    }
    var thumbPreview by remember(url, thumbLookupKey) {
        mutableStateOf<ImageBitmap?>(null)
    }

    LaunchedEffect(url, thumbLookupKey, image == null) {
        if (image != null) return@LaunchedEffect
        if (url.isBlank() && thumbLookupKey.isBlank()) {
            thumbPreview = null
            return@LaunchedEffect
        }
        thumbPreview = withContext(Dispatchers.Default) {
            val tt = extractImdbId(thumbLookupKey)
            ThumbHash.previewBitmapFor(
                url.takeIf { it.isNotBlank() },
                thumbLookupKey.takeIf { it.isNotBlank() },
                tt?.let { "imdb:$it" },
                tt,
            )
        }
    }

    LaunchedEffect(url, fallbackUrl, legacyCacheUrls, metaEpoch, maxWidthPx, maxHeightPx, opaque) {
        TvImageCache.loadImageResolvingBridgeAttach(
            primaryUrl = url,
            fallbackUrl = fallbackUrl,
            legacyCacheUrls = legacyCacheUrls,
            maxWidthPx = maxWidthPx,
            maxHeightPx = maxHeightPx,
            opaque = opaque,
        ) { loaded ->
            image = loaded
        }
    }

    val sleeve = tvSleeveColor(seed)
    Box(
        modifier = modifier.background(
            Brush.verticalGradient(listOf(sleeve, TvSurface)),
        ),
        contentAlignment = Alignment.Center,
    ) {
        val loaded = image
        val preview = thumbPreview
        when {
            loaded != null -> {
                Image(
                    bitmap = loaded,
                    contentDescription = fallbackTitle,
                    contentScale = contentScale,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            preview != null -> {
                Image(
                    bitmap = preview,
                    contentDescription = fallbackTitle,
                    contentScale = contentScale,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            else -> {
                Text(
                    text = monogram.ifBlank { fallbackTitle.take(2).uppercase(Locale.ROOT) },
                    color = TvInk.copy(alpha = 0.72f),
                    fontSize = 26.sp,
                    fontWeight = FontWeight.Bold,
                    textAlign = TextAlign.Center,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(12.dp),
                )
            }
        }
    }
}
