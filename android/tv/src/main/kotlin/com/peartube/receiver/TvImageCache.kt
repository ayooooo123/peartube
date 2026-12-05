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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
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

    internal fun isStaleLoopbackUrl(url: String): Boolean {
        val afterScheme = url.substringAfter("://", "")
        val hostPort = afterScheme.substringBefore('/').lowercase(Locale.ROOT)
        return hostPort.startsWith("127.0.0.1:") || hostPort.startsWith("localhost:") || hostPort.startsWith("[::1]:")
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
        image = if (logoUrl.isNotBlank()) {
            ExternalImageCache.load(
                rawUrl = logoUrl,
                maxWidthPx = TvImageCache.LOGO_MAX_W,
                maxHeightPx = TvImageCache.LOGO_MAX_H,
                opaque = false,
            )
        } else {
            null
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

@Composable
fun TvPosterImage(
    url: String,
    fallbackTitle: String,
    monogram: String,
    seed: Long,
    modifier: Modifier = Modifier,
    thumbLookupKey: String = "",
    contentScale: ContentScale = ContentScale.Crop,
    maxWidthPx: Int = TvImageCache.POSTER_MAX_W,
    maxHeightPx: Int = TvImageCache.POSTER_MAX_H,
    opaque: Boolean = true,
) {
    val metaEpoch by ExternalDiscoveryApi.localMetaEpoch.collectAsState()
    var image by remember(url, metaEpoch, maxWidthPx, maxHeightPx) {
        mutableStateOf<ImageBitmap?>(
            if (url.isNotBlank()) ExternalImageCache.get(url, maxWidthPx, maxHeightPx) else null,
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

    LaunchedEffect(url, metaEpoch, maxWidthPx, maxHeightPx, opaque) {
        if (url.isNotBlank()) {
            image = ExternalImageCache.load(
                rawUrl = url,
                maxWidthPx = maxWidthPx,
                maxHeightPx = maxHeightPx,
                opaque = opaque,
            )
        } else {
            image = null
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
