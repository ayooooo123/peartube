package com.peartube.receiver

import android.content.Context
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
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
import com.peartube.app.imdbPosterUrl
import com.peartube.app.titleArtUrl
import com.peartube.shared.ActiveEngineBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import java.net.URI
import java.util.Locale

object TvImageCache {
    const val POSTER_MAX_W = 320
    const val POSTER_MAX_H = 480
    const val THUMB_16_9_MAX_W = 560
    const val THUMB_16_9_MAX_H = 315
    const val WIDE_CARD_MAX_W = 720
    const val WIDE_CARD_MAX_H = 405
    const val BACKDROP_MAX_W = 1280
    const val BACKDROP_MAX_H = 720

    private val YT_VIDEO_ID_RE = Regex("^[A-Za-z0-9_-]{11}$")

    fun init(context: Context) = ExternalImageCache.init(context)

    fun resolveLoopbackImageUrl(rawUrl: String?, apiUrl: String?): String {
        val clean = rawUrl?.trim().orEmpty()
        if (clean.isEmpty()) return ""
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        if (clean.startsWith("http://", ignoreCase = true) || clean.startsWith("https://", ignoreCase = true)) {
            if (base.isNotEmpty() && ExternalImageCache.isLoopbackUrl(clean)) {
                val pathStart = clean.indexOf('/', startIndex = clean.indexOf("://") + 3)
                if (pathStart >= 0) return "$base${clean.substring(pathStart)}"
            }
            return clean
        }
        if (base.isEmpty()) return clean
        return if (clean.startsWith("/")) "$base$clean" else "$base/$clean"
    }

    /** Whether an image can fill an open 16:9 card (backdrop route answers with a poster when wide art is missing). */
    fun isWideArt(width: Int, height: Int): Boolean = height > 0 && width >= height * 1.3f

    internal fun extractYouTubeVideoId(externalUrl: String?): String? {
        val clean = externalUrl?.trim().orEmpty()
        if (clean.isEmpty()) return null
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null
        val host = uri.host?.lowercase(Locale.ROOT).orEmpty().removePrefix("www.")
        val path = uri.path.orEmpty().trim('/')
        val candidate = when {
            host == "youtu.be" -> path.substringBefore('/')
            host in setOf("youtube.com", "m.youtube.com", "music.youtube.com") -> when {
                path == "watch" -> uri.rawQuery.orEmpty().split('&').firstOrNull { it.startsWith("v=") }?.removePrefix("v=")?.substringBefore('&').orEmpty()
                path.startsWith("shorts/") -> path.removePrefix("shorts/").substringBefore('/')
                path.startsWith("live/") -> path.removePrefix("live/").substringBefore('/')
                path.startsWith("embed/") -> path.removePrefix("embed/").substringBefore('/')
                else -> ""
            }
            else -> ""
        }
        return candidate.takeIf { YT_VIDEO_ID_RE.matches(it) }
    }

    fun youtubeThumbnailFallbackUrl(externalUrl: String?): String =
        extractYouTubeVideoId(externalUrl)?.let { "https://i.ytimg.com/vi/$it/hqdefault.jpg" }.orEmpty()

    fun resolveRecentWatchImageUrls(item: TvRecentWatchItem, apiUrl: String?, failClosed: Boolean): Pair<String, String> {
        val rawExtThumb = item.thumbnailUrl.takeIf { it.isNotBlank() }?.let { raw ->
            val resolved = resolveLoopbackImageUrl(raw, apiUrl)
            if (item.imdbId.isNotBlank()) titleArtUrl(resolved, "backdrop", item.imdbId) else resolved
        }.orEmpty()
        val extThumb = rawExtThumb.takeIf { !failClosed || ExternalImageCache.isLoopbackUrl(it) }.orEmpty()
        val backdrop = if (item.imdbId.isNotBlank()) resolveBackdropUrl(item.backdropUrl, item.imdbId, apiUrl, failClosed) else ""
        val poster = if (item.imdbId.isNotBlank()) resolvePosterUrl(null, item.imdbId, apiUrl, failClosed) else ""
        val ytFallback = if (!failClosed) youtubeThumbnailFallbackUrl(item.externalUrl) else ""
        val primary = extThumb.ifBlank { backdrop }.ifBlank { poster }.ifBlank { ytFallback }
        val fallback = when {
            extThumb.isNotBlank() -> backdrop.ifBlank { poster }.ifBlank { ytFallback }
            backdrop.isNotBlank() -> poster
            else -> ""
        }.takeUnless { it == primary }.orEmpty()
        return primary to fallback
    }

    fun resolveRecentWatchBackdropUrls(item: TvRecentWatchItem, apiUrl: String?, failClosed: Boolean): Pair<String, String> {
        val (cardPrimary, cardFallback) = resolveRecentWatchImageUrls(item, apiUrl, failClosed)
        if (item.imdbId.isBlank()) return cardPrimary to cardFallback
        val backdrop = resolveBackdropUrl(item.backdropUrl, item.imdbId, apiUrl, failClosed)
        val poster = resolvePosterUrl(null, item.imdbId, apiUrl, failClosed)
        val primary = backdrop.ifBlank { cardPrimary }
        val fallback = listOf(cardPrimary, poster, cardFallback).firstOrNull { it.isNotBlank() && it != primary }.orEmpty()
        return primary to fallback
    }

    fun legacyLoopbackUrlsFor(
        item: TvRecentWatchItem,
        legacyOrigins: List<String> = ExternalImageCache.knownLegacyLoopbackOrigins(),
    ): List<String> {
        val out = LinkedHashSet<String>()
        for (raw in listOf(item.thumbnailUrl.trim(), item.backdropUrl.trim())) {
            if (raw.isEmpty()) continue
            when {
                ExternalImageCache.isLoopbackUrl(raw) -> out.add(raw)
                raw.startsWith("/") -> legacyOrigins.forEach { origin ->
                    val base = origin.trim().trimEnd('/')
                    if (base.isNotEmpty() && ExternalImageCache.isLoopbackUrl(base)) out.add("$base$raw")
                }
            }
        }
        return out.toList()
    }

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
            return ExternalImageCache.load(targetUrl, maxWidthPx, maxHeightPx, opaque = opaque, legacyCacheUrls = legacyCacheUrls)
        }

        val epochBefore = ActiveEngineBridge.epoch.value
        val bridgeReadyBefore = ActiveEngineBridge.isBinaryApiReady()
        val primaryLoaded = fetchUrl(primaryUrl)
        val initial = primaryLoaded ?: fallbackUrl.takeIf { it.isNotBlank() && it != primaryUrl }?.let { fetchUrl(it) }
        onResult(initial)

        val primaryIsIpc = ExternalImageCache.isVirtualIpcUrl(primaryUrl)
        val fallbackIsIpc = ExternalImageCache.isVirtualIpcUrl(fallbackUrl)
        // Clearnet stand-ins stay out of ExternalImageCache's memory cache; only skip retry when primaryUrl resolved locally.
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
            fetchUrl(fallbackUrl)?.let(onResult)
        }
    }

    private fun resolveTitleArtUrl(
        rawUrl: String?,
        imdbOrId: String?,
        apiUrl: String?,
        failClosed: Boolean,
        kind: String,
        cachedLookup: (String) -> String?,
        preferClearnetFallback: (String) -> String?,
        preferLoopbackOverClearnet: Boolean,
    ): String {
        // A catalog `/v1/art/<hash>` link becomes the title route, which falls back when this device lacks the hash.
        val explicit = titleArtUrl(resolveLoopbackImageUrl(rawUrl, apiUrl), kind, imdbOrId)
        if (explicit.isNotEmpty() && (!failClosed || ExternalImageCache.isLoopbackUrl(explicit))) return explicit
        val tt = extractImdbId(imdbOrId) ?: return ""
        val cached = cachedLookup(tt)
            ?.let { titleArtUrl(resolveLoopbackImageUrl(it, apiUrl), kind, tt) }
            ?.takeIf { it.isNotEmpty() && (!failClosed || ExternalImageCache.isLoopbackUrl(it)) }
        if (!cached.isNullOrEmpty()) return cached
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        val loopback = if (base.isNotEmpty()) "$base/v1/$kind/$tt" else ""
        if (failClosed) return loopback
        return if (preferLoopbackOverClearnet) {
            loopback.ifBlank { preferClearnetFallback(tt).orEmpty() }
        } else {
            preferClearnetFallback(tt).orEmpty().ifBlank { loopback }
        }
    }

    fun resolvePosterUrl(rawUrl: String?, imdbOrId: String?, apiUrl: String?, failClosed: Boolean): String =
        resolveTitleArtUrl(
            rawUrl = rawUrl,
            imdbOrId = imdbOrId,
            apiUrl = apiUrl,
            failClosed = failClosed,
            kind = "poster",
            cachedLookup = ExternalDiscoveryApi::cachedImdbPosterUrl,
            preferClearnetFallback = ::imdbPosterUrl,
            preferLoopbackOverClearnet = true,
        )

    fun resolveBackdropUrl(rawUrl: String?, imdbOrId: String?, apiUrl: String?, failClosed: Boolean): String =
        resolveTitleArtUrl(
            rawUrl = rawUrl,
            imdbOrId = imdbOrId,
            apiUrl = apiUrl,
            failClosed = failClosed,
            kind = "backdrop",
            cachedLookup = ExternalDiscoveryApi::cachedImdbBackdropUrl,
            preferClearnetFallback = ::imdbHeroBackdropUrl,
            preferLoopbackOverClearnet = false,
        )
}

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
        mutableStateOf(
            url.takeIf { it.isNotBlank() }?.let { ExternalImageCache.get(it, maxWidthPx, maxHeightPx) }
                ?: fallbackUrl.takeIf { it.isNotBlank() && it != url }?.let { ExternalImageCache.get(it, maxWidthPx, maxHeightPx) },
        )
    }
    var thumbPreview by remember(url, thumbLookupKey) { mutableStateOf<ImageBitmap?>(null) }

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
        TvImageCache.loadImageResolvingBridgeAttach(url, fallbackUrl, legacyCacheUrls, maxWidthPx, maxHeightPx, opaque) {
            image = it
        }
    }

    Box(
        modifier = modifier.background(Brush.verticalGradient(listOf(tvSleeveColor(seed), TvSurface))),
        contentAlignment = Alignment.Center,
    ) {
        val shown = image ?: thumbPreview
        if (shown != null) {
            Image(bitmap = shown, contentDescription = fallbackTitle, contentScale = contentScale, modifier = Modifier.fillMaxSize())
        } else {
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
