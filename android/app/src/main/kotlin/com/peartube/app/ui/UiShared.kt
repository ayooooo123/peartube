package com.peartube.app.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.CinemaTitleMeta
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import com.peartube.app.TrackMenuTarget
import com.peartube.app.YtmSongItem
import kotlinx.coroutines.delay

@Composable
internal fun rememberExternalBitmap(
    primaryUrl: String?,
    fallbackUrl: String? = null,
    opaque: Boolean = true,
    retryOnMiss: Boolean = false,
): ImageBitmap? {
    val p = primaryUrl?.takeIf { it.isNotBlank() }
    val f = fallbackUrl?.takeIf { it.isNotBlank() }
    val bitmap by produceState<ImageBitmap?>(
        initialValue = p?.let { ExternalImageCache.get(it) } ?: f?.let { ExternalImageCache.get(it) },
        key1 = p,
        key2 = f,
    ) {
        suspend fun loadOne(url: String): ImageBitmap? {
            var loaded = ExternalImageCache.load(url, opaque = opaque)
            if (loaded == null && retryOnMiss && !ExternalDiscoveryApi.isFailClosed()) {
                delay(350)
                ExternalImageCache.clearNegativeEntry(url)
                loaded = ExternalImageCache.load(url, opaque = opaque)
            }
            return loaded
        }
        value = when {
            p != null -> loadOne(p) ?: f?.let { loadOne(it) }
            f != null -> loadOne(f)
            else -> null
        }
    }
    return bitmap
}

@Composable
internal fun rememberTitleMeta(
    imdbId: String?,
    fallbackTitle: String? = null,
    isSeries: Boolean = false,
    key: Any? = imdbId,
): CinemaTitleMeta? {
    val meta by produceState<CinemaTitleMeta?>(
        initialValue = imdbId?.takeIf { it.isNotBlank() }?.let { ExternalDiscoveryApi.cachedTitleMeta(it, isSeries = isSeries) },
        key1 = key,
        key2 = imdbId,
        key3 = isSeries,
    ) {
        val resolved = imdbId?.takeIf { it.isNotBlank() }
            ?: fallbackTitle?.takeIf { it.isNotBlank() }?.let { ExternalDiscoveryApi.resolveTitleImdb(it, isSeries = isSeries) }
        value = if (!resolved.isNullOrBlank()) ExternalDiscoveryApi.loadTitleMeta(resolved, isSeries = isSeries) else null
    }
    return meta
}

@Composable
internal fun AsyncBitmapBox(
    bitmap: ImageBitmap?,
    contentDescription: String?,
    modifier: Modifier = Modifier,
    fallback: @Composable BoxScope.() -> Unit,
) {
    Box(modifier = modifier, contentAlignment = Alignment.Center) {
        if (bitmap != null) {
            Image(
                bitmap = bitmap,
                contentDescription = contentDescription,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            fallback()
        }
    }
}

@Composable
internal fun InlineLoadingRow(
    text: String,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        CircularProgressIndicator(color = Brand, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
        Text(text, color = Dim, fontSize = 13.sp)
    }
}

@Composable
internal fun DurationOverlayTag(
    text: String,
    modifier: Modifier = Modifier,
    fontSize: TextUnit = 10.sp,
    monospace: Boolean = false,
    bg: Color = Bg.copy(alpha = 0.86f),
    textColor: Color = Ink,
) {
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(4.dp))
            .background(bg)
            .padding(horizontal = 5.dp, vertical = 2.dp),
    ) {
        Text(
            text = text,
            color = textColor,
            fontSize = fontSize,
            fontWeight = if (monospace) FontWeight.SemiBold else FontWeight.Medium,
            fontFamily = if (monospace) FontFamily.Monospace else FontFamily.Default,
        )
    }
}

internal fun ytmTrackMenuTarget(song: YtmSongItem, inLibrary: Boolean): TrackMenuTarget = TrackMenuTarget(
    title = song.title,
    artist = song.artist,
    artistBrowseId = song.artistBrowseId,
    album = song.album,
    albumBrowseId = song.albumBrowseId,
    videoId = song.videoId,
    durationText = song.durationText,
    playsText = song.playsText,
    artUrl = song.artUrl,
    inLibrary = inLibrary,
    isExternal = true,
    ytmSong = song,
)
