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
import com.peartube.app.imdbBackdropUrl
import com.peartube.app.imdbPosterUrl
import java.util.Locale

/**
 * TV artwork helper bridging [ExternalImageCache] (3-hop manual HTTP->HTTPS redirect handling
 * for `/v1/poster/:tt` -> `images.metahub.space`, domain allowlisting, and fail-closed privacy)
 * and [ThumbHash] fallback placeholders.
 */
object TvImageCache {
    fun init(context: Context) {
        ExternalImageCache.init(context)
    }

    fun resolveLoopbackImageUrl(rawUrl: String?, apiUrl: String?): String {
        val clean = rawUrl?.trim().orEmpty()
        if (clean.isEmpty()) return ""
        if (clean.startsWith("http://", ignoreCase = true) || clean.startsWith("https://", ignoreCase = true)) {
            return clean
        }
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        if (base.isEmpty()) return clean
        return if (clean.startsWith("/")) "$base$clean" else "$base/$clean"
    }

    fun resolvePosterUrl(
        rawUrl: String?,
        imdbOrId: String?,
        apiUrl: String?,
        failClosed: Boolean,
    ): String {
        val explicit = resolveLoopbackImageUrl(rawUrl, apiUrl)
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
        val explicit = resolveLoopbackImageUrl(rawUrl, apiUrl)
        if (explicit.isNotEmpty() && (!failClosed || ExternalImageCache.isLoopbackUrl(explicit))) {
            return explicit
        }
        val tt = extractImdbId(imdbOrId) ?: return ""
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        if (failClosed) {
            return if (base.isNotEmpty()) "$base/v1/backdrop/$tt" else ""
        }
        return if (base.isNotEmpty()) "$base/v1/backdrop/$tt" else imdbBackdropUrl(tt).orEmpty()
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
) {
    val metaEpoch by ExternalDiscoveryApi.localMetaEpoch.collectAsState()
    var image by remember(url, metaEpoch) {
        mutableStateOf<ImageBitmap?>(if (url.isNotBlank()) ExternalImageCache.get(url) else null)
    }
    val thumbPreview = remember(url, thumbLookupKey) {
        val tt = extractImdbId(thumbLookupKey)
        ThumbHash.previewBitmapFor(
            url.takeIf { it.isNotBlank() },
            thumbLookupKey.takeIf { it.isNotBlank() },
            tt?.let { "imdb:$it" },
            tt,
        )
    }

    LaunchedEffect(url, metaEpoch) {
        if (url.isNotBlank()) {
            image = ExternalImageCache.load(url)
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
        when {
            loaded != null -> {
                Image(
                    bitmap = loaded,
                    contentDescription = fallbackTitle,
                    contentScale = contentScale,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            thumbPreview != null -> {
                Image(
                    bitmap = thumbPreview,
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
