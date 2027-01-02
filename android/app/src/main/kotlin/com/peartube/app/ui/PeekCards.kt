package com.peartube.app.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.peartube.app.AppModel
import com.peartube.app.CINEMA_GENRES
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.DiscoverTab
import com.peartube.app.ExternalVideoPick
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.PeekTarget
import com.peartube.app.Room
import com.peartube.app.SuggestedAlbum
import com.peartube.app.SuggestedArtist
import com.peartube.app.WatchProgress
import com.peartube.app.imdbBackdropUrl
import com.peartube.app.imdbPosterUrl
import com.peartube.app.isDownloading
import com.peartube.app.isSaved
import com.peartube.app.plural
import com.peartube.app.primaryEntryForVideo
import com.peartube.app.sleeveHash
import com.peartube.app.tileFactsLine
import com.peartube.app.tileStateLabel
import com.peartube.app.toTrackItems
import com.peartube.shared.formatBytes
import kotlin.random.Random

private val PeekCardShape = RoundedCornerShape(24.dp)

private data class PeekSecondaryAction(
    val text: String,
    val icon: ImageVector,
    val tint: Color = Ink,
    val enabled: Boolean = true,
    val containerColor: Color = CardElevated,
    val onClick: () -> Unit,
)

@Composable
private fun PeekModalFrame(
    onDismiss: () -> Unit,
    surfaceColor: Color = CardBg,
    content: @Composable () -> Unit,
) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Bg.copy(alpha = 0.82f))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = onDismiss,
                ),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .widthIn(max = 360.dp)
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp)
                    .shadow(28.dp, PeekCardShape)
                    .clip(PeekCardShape)
                    .background(surfaceColor)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                    ),
            ) {
                content()
            }
        }
    }
}

@Composable
fun PeekCardOverlay(
    model: AppModel,
    catalog: LibraryCatalog,
    target: PeekTarget,
    onDismiss: () -> Unit,
    onOpenTitle: (String) -> Unit,
    onOpenAlbum: (String) -> Unit,
) {
    var visible by remember { mutableStateOf(false) }
    LaunchedEffect(target) { visible = true }

    PeekModalFrame(onDismiss = onDismiss, surfaceColor = CardBg) {
        AnimatedVisibility(
            visible = visible,
            enter = fadeIn(tween(170)) + scaleIn(initialScale = 0.92f, animationSpec = tween(200)),
            exit = fadeOut(tween(120)),
        ) {
            when (target) {
                is PeekTarget.LibraryTitle -> LibraryTitlePeekContent(model, target.tile, onDismiss, onOpenTitle)
                is PeekTarget.LibraryAlbum -> LibraryAlbumPeekContent(model, catalog, target.album, onDismiss, onOpenAlbum)
                is PeekTarget.DiscoverCinema -> DiscoverCinemaPeekContent(model, catalog, target.item, onDismiss, onOpenTitle)
                is PeekTarget.DiscoverVideo -> DiscoverVideoPeekContent(model, target.video, onDismiss)
                is PeekTarget.DiscoverAlbum -> DiscoverAlbumPeekContent(model, target.album, onDismiss)
            }
        }
    }
}

@Composable
private fun PeekCardBody(
    title: String,
    primaryLabel: String,
    primaryIcon: ImageVector,
    onPrimaryClick: () -> Unit,
    secondaryActions: List<PeekSecondaryAction>,
    modifier: Modifier = Modifier,
    titleSize: TextUnit = 20.sp,
    titleLineHeight: TextUnit = TextUnit.Unspecified,
    centered: Boolean = false,
    topPadding: Dp = 0.dp,
    primaryEnabled: Boolean = true,
    description: String? = null,
    descriptionMaxLines: Int = 3,
    subtitle: @Composable () -> Unit,
) {
    val align = if (centered) Alignment.CenterHorizontally else Alignment.Start
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(start = 18.dp, end = 18.dp, top = topPadding, bottom = 18.dp),
        horizontalAlignment = align,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(horizontalAlignment = align, verticalArrangement = Arrangement.spacedBy(if (centered) 3.dp else 4.dp)) {
            Text(
                text = title,
                color = Ink,
                fontSize = titleSize,
                lineHeight = titleLineHeight,
                fontWeight = FontWeight.Bold,
                letterSpacing = if (titleSize < 20.sp) (-0.4).sp else (-0.5).sp,
                textAlign = if (centered) TextAlign.Center else TextAlign.Start,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            subtitle()
        }
        if (!description.isNullOrBlank()) {
            Text(
                text = description,
                color = Dim,
                fontSize = 13.sp,
                lineHeight = 18.sp,
                maxLines = descriptionMaxLines,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.height(2.dp))
        HeroPrimaryButton(
            text = primaryLabel,
            icon = primaryIcon,
            shape = PillShape,
            enabled = primaryEnabled,
            onClick = onPrimaryClick,
            modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
        )
        if (secondaryActions.size == 1) {
            val a = secondaryActions[0]
            PeekGlassPillButton(
                text = a.text,
                icon = a.icon,
                tint = a.tint,
                enabled = a.enabled,
                containerColor = a.containerColor,
                onClick = a.onClick,
                modifier = Modifier.fillMaxWidth(),
            )
        } else if (secondaryActions.isNotEmpty()) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                secondaryActions.forEach { a ->
                    PeekGlassPillButton(
                        text = a.text,
                        icon = a.icon,
                        tint = a.tint,
                        enabled = a.enabled,
                        containerColor = a.containerColor,
                        onClick = a.onClick,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
private fun PeekAlbumArtHeader(
    hue: Int,
    onDismiss: (() -> Unit)?,
    bottomColor: Color = CardBg,
    topPadding: Dp = 18.dp,
    bottomPadding: Dp = 12.dp,
    artwork: @Composable () -> Unit,
) {
    val glowHue = ((hue % 360) + 360) % 360
    val topGlow = Color.hsl(glowHue.toFloat(), 0.56f, 0.24f, alpha = 0.44f)
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .background(
                Brush.verticalGradient(
                    0.0f to topGlow,
                    0.75f to bottomColor.copy(alpha = 0.86f),
                    1.0f to bottomColor,
                ),
            )
            .padding(top = topPadding, bottom = bottomPadding),
    ) {
        if (onDismiss != null) {
            PeekCloseCircle(
                onDismiss = onDismiss,
                modifier = Modifier.align(Alignment.TopEnd).padding(end = 14.dp),
            )
        }
        Box(
            modifier = Modifier
                .align(Alignment.Center)
                .padding(top = if (onDismiss != null) 8.dp else 0.dp),
        ) {
            artwork()
        }
    }
}

@Composable
private fun LibraryTitlePeekContent(
    model: AppModel,
    tile: LibraryTile,
    onDismiss: () -> Unit,
    onOpenTitle: (String) -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val history by model.watchHistory.collectAsState()
    val isSeries = tile.kind == LibraryKind.Series
    val primaryEntry = remember(tile, history) { primaryEntryForVideo(tile, history) }
    val resumePos = primaryEntry?.let { history[it.key]?.takeIf { p -> p.partial }?.positionMs }
    val hasResume = resumePos != null && resumePos > 0L

    val meta = rememberTitleMeta(imdbId = tile.imdb, fallbackTitle = tile.title, isSeries = isSeries, key = tile.key)
    val artBitmap = rememberExternalBitmap(
        primaryUrl = meta?.backdropUrl?.takeIf { it.isNotBlank() } ?: imdbBackdropUrl(tile.imdb),
        fallbackUrl = meta?.posterUrl?.takeIf { it.isNotBlank() } ?: imdbPosterUrl(tile.imdb),
    )

    val (stateLabel, savedAll) = remember(tile) { tileStateLabel(tile) }
    val sizeText = remember(primaryEntry, tile) {
        (primaryEntry?.size?.takeIf { it > 0L } ?: tile.totalSize.takeIf { it > 0L })?.let { formatBytes(it) }
    }
    val statusPillText = remember(stateLabel, sizeText) { listOfNotNull(stateLabel, sizeText).joinToString(" · ") }
    val alreadySaved = savedAll || (primaryEntry != null && isSaved(primaryEntry))
    val pinning = primaryEntry != null && isDownloading(primaryEntry)

    Column(modifier = Modifier.fillMaxWidth()) {
        PeekBackdropHeader(
            bitmap = artBitmap,
            title = tile.title,
            seed = tile.seed,
            badgeText = statusPillText,
            badgeAccent = alreadySaved,
            onDismiss = onDismiss,
        )
        PeekCardBody(
            title = tile.title,
            description = meta?.description?.takeIf { it.isNotBlank() },
            primaryLabel = if (hasResume) "Resume" else "Play",
            primaryIcon = PlayIcon,
            onPrimaryClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                onDismiss()
                if (primaryEntry != null) {
                    model.playEntryOrCascade(primaryEntry, tile = tile, fallbackImdb = meta?.imdbId, startPositionMs = resumePos)
                } else {
                    onOpenTitle(tile.key)
                }
            },
            secondaryActions = buildList {
                if (tile.kind == LibraryKind.Movie || tile.kind == LibraryKind.Series) {
                    add(PeekSecondaryAction("Sources", GlobeIcon) {
                        onDismiss()
                        model.openSourcesForTitle(tile = tile, primaryEntry = primaryEntry, fallbackImdb = meta?.imdbId)
                    })
                }
                add(PeekSecondaryAction("Cast", CastIcon) {
                    onDismiss()
                    if (primaryEntry != null) model.openTvsPickerForEntry(primaryEntry, resumePos ?: 0L)
                    else model.openCastSheet()
                })
                add(
                    PeekSecondaryAction(
                        text = when {
                            alreadySaved -> "Downloaded"
                            pinning -> "Downloading…"
                            else -> "Download"
                        },
                        icon = if (alreadySaved) CheckIcon else DownloadIcon,
                        tint = if (alreadySaved) Accent else Ink,
                        enabled = !alreadySaved && !pinning && primaryEntry != null,
                    ) {
                        if (primaryEntry != null) {
                            model.pinEntry(primaryEntry)
                            onDismiss()
                        }
                    },
                )
                add(PeekSecondaryAction("Details", InfoIcon) {
                    onDismiss()
                    onOpenTitle(tile.key)
                })
            },
        ) {
            PeekMetadataLine(
                year = meta?.year?.takeIf { it.isNotBlank() } ?: tile.year,
                runtime = meta?.runtime?.takeIf { it.isNotBlank() },
                rating = meta?.rating?.takeIf { it.isNotBlank() },
                fallback = tileFactsLine(tile),
            )
        }
    }
}

@Composable
private fun LibraryAlbumPeekContent(
    model: AppModel,
    catalog: LibraryCatalog,
    album: LibraryTile,
    onDismiss: () -> Unit,
    onOpenAlbum: (String) -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val albumTitle = album.album.ifBlank { album.title }
    val tracks = remember(album, catalog) { catalog.asListed(album.toTrackItems()) }
    // About the songs that the buttons play: the album can have other rows by now.
    val (stateLabel, savedAll) = remember(album, tracks) {
        val songs = tracks.map { it.entry }
        val shown = album.items.zip(songs) { item, song -> item.copy(entry = song) }
        val isPartial = songs.any { !isSaved(it) && it.cachedBytes > 0L }
        tileStateLabel(album.copy(items = shown, saved = songs.count(::isSaved), partial = isPartial))
    }

    Column(modifier = Modifier.fillMaxWidth()) {
        PeekAlbumArtHeader(hue = album.hue, onDismiss = onDismiss) {
            AlbumSleeve(
                hue = album.hue,
                seed = album.seed,
                monogramText = album.monogramText,
                artist = album.artist,
                albumName = albumTitle,
                cornerRadius = 16.dp,
                borderless = true,
                fontSize = 28.sp,
                modifier = Modifier.size(136.dp).shadow(18.dp, RoundedCornerShape(16.dp)),
            )
        }
        PeekCardBody(
            title = albumTitle,
            centered = true,
            primaryLabel = "Play Now",
            primaryIcon = PlayIcon,
            primaryEnabled = tracks.isNotEmpty(),
            onPrimaryClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                if (tracks.isNotEmpty()) model.music.playTrackList(tracks, -1, albumTitle, shuffleOn = false)
                onDismiss()
            },
            secondaryActions = listOf(
                PeekSecondaryAction("Play Next", QueueMusicIcon, enabled = tracks.isNotEmpty()) {
                    if (model.music.playNext(tracks, albumTitle)) model.notice.value = "Playing $albumTitle next"
                    onDismiss()
                },
                PeekSecondaryAction("Shuffle", ShuffleIcon, enabled = tracks.isNotEmpty()) {
                    if (tracks.isNotEmpty()) model.music.playTrackList(tracks, -1, albumTitle, shuffleOn = true)
                    onDismiss()
                },
                PeekSecondaryAction("Open", InfoIcon) {
                    onDismiss()
                    onOpenAlbum(album.key)
                },
            ),
        ) {
            if (album.artist.isNotBlank()) {
                Text(
                    text = album.artist,
                    color = Ink.copy(alpha = 0.84f),
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    textAlign = TextAlign.Center,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                text = "${plural(album.items.size, "track", "tracks")} · $stateLabel",
                color = if (savedAll) Accent else Dim,
                fontSize = 12.sp,
                textAlign = TextAlign.Center,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun DiscoverCinemaPeekContent(
    model: AppModel,
    catalog: LibraryCatalog,
    item: CinemaDiscoverItem,
    onDismiss: () -> Unit,
    onOpenTitle: (String) -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val isSeries = item.kind == "series"
    val fullMeta = rememberTitleMeta(imdbId = item.imdbId, isSeries = isSeries)
    val posterUrl = fullMeta?.posterUrl?.takeIf { it.isNotBlank() }
        ?: item.posterUrl.takeIf { it.isNotBlank() }
        ?: imdbPosterUrl(item.imdbId)
    val artBitmap = rememberExternalBitmap(
        primaryUrl = fullMeta?.backdropUrl?.takeIf { it.isNotBlank() }
            ?: item.backdropUrl.takeIf { it.isNotBlank() }
            ?: imdbBackdropUrl(item.imdbId),
        fallbackUrl = posterUrl,
    )

    val inLibraryTile = remember(catalog.videos, item.imdbId) {
        catalog.videos.firstOrNull { it.imdb.equals(item.imdbId, ignoreCase = true) }
    }
    val year = fullMeta?.year?.takeIf { it.isNotBlank() } ?: item.year
    val runtime = fullMeta?.runtime?.takeIf { it.isNotBlank() } ?: item.runtime
    val rating = fullMeta?.rating?.takeIf { it.isNotBlank() } ?: item.rating
    val genres = fullMeta?.genres?.takeIf { it.isNotEmpty() } ?: item.genres
    val description = fullMeta?.description?.takeIf { it.isNotBlank() } ?: item.description
    val firstGenre = genres.firstOrNull()?.takeIf { it.isNotBlank() }
    val yearInt = remember(year) { year.take(4).toIntOrNull() }

    Column(modifier = Modifier.fillMaxWidth()) {
        PeekBackdropHeader(
            bitmap = artBitmap,
            title = item.title,
            seed = sleeveHash(item.title),
            badgeText = if (inLibraryTile != null) "In your library" else "PEEK",
            badgeAccent = inLibraryTile != null,
            onDismiss = onDismiss,
        )
        PeekCardBody(
            title = item.title,
            description = description.takeIf { it.isNotBlank() },
            primaryLabel = if (isSeries) "Play S01E01" else "Play",
            primaryIcon = PlayIcon,
            onPrimaryClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                onDismiss()
                if (isSeries) {
                    model.startCatalogSeriesQueue(item.imdbId, item.title, yearInt, posterUrl.orEmpty(), startSeason = 1, startEpisode = 1, shuffle = false)
                } else {
                    model.playAnyTitle("imdb:${item.imdbId}", item.imdbId, "movie", item.title, yearInt)
                }
            },
            secondaryActions = buildList {
                add(PeekSecondaryAction("Sources", GlobeIcon) {
                    onDismiss()
                    model.openSourcesPicker(
                        id = if (isSeries) "imdb:${item.imdbId}:s01e01" else "imdb:${item.imdbId}",
                        imdbId = item.imdbId,
                        type = if (isSeries) "series" else "movie",
                        title = item.title,
                        year = yearInt,
                        season = if (isSeries) 1 else null,
                        episode = if (isSeries) 1 else null,
                    )
                })
                if (isSeries) {
                    add(PeekSecondaryAction("Shuffle", ShuffleIcon) {
                        onDismiss()
                        model.startCatalogSeriesQueue(item.imdbId, item.title, yearInt, posterUrl.orEmpty(), shuffle = true)
                    })
                } else if (firstGenre != null) {
                    val targetGenre = mapToDiscoverGenre(firstGenre)
                    add(PeekSecondaryAction("More $targetGenre", SparklesIcon) {
                        onDismiss()
                        model.selectRoom(Room.Watch, tab = 0)
                        model.setDiscoverTab(DiscoverTab.Cinema)
                        model.loadCinemaDiscover(targetGenre)
                    })
                }
                add(PeekSecondaryAction("Details", InfoIcon) {
                    onDismiss()
                    if (inLibraryTile != null) onOpenTitle(inLibraryTile.key) else model.openCinemaDetail(item)
                })
            },
        ) {
            PeekMetadataLine(year, runtime, rating, fallback = if (isSeries) "TV Show" else "Movie")
            if (genres.isNotEmpty()) {
                Text(
                    text = genres.take(3).joinToString(" · "),
                    color = BrandHover,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun DiscoverVideoPeekContent(
    model: AppModel,
    video: ExternalVideoPick,
    onDismiss: () -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val copyText = rememberCopyText()
    val thumbBitmap = rememberExternalBitmap(video.thumbUrl)

    Column(modifier = Modifier.fillMaxWidth()) {
        Box(
            modifier = Modifier.fillMaxWidth().height(176.dp).background(CardElevated),
            contentAlignment = Alignment.Center,
        ) {
            AsyncBitmapBox(thumbBitmap, video.title, Modifier.fillMaxSize()) {
                Icon(WatchIcon, null, tint = SourceYoutube.copy(alpha = 0.65f), modifier = Modifier.size(36.dp))
            }
            Canvas(Modifier.fillMaxSize()) {
                drawRect(
                    Brush.verticalGradient(
                        0.0f to Bg.copy(alpha = 0.30f),
                        0.50f to Color.Transparent,
                        0.84f to CardBg.copy(alpha = 0.88f),
                        1.0f to CardBg,
                    ),
                )
            }
            Box(
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(14.dp)
                    .clip(PillShape)
                    .background(Bg.copy(alpha = 0.72f))
                    .border(0.75.dp, SourceYoutube.copy(alpha = 0.50f), PillShape)
                    .padding(horizontal = 10.dp, vertical = 4.dp),
            ) {
                Text("YouTube", color = Ink, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
            }
            PeekCloseCircle(onDismiss = onDismiss, modifier = Modifier.align(Alignment.TopEnd).padding(14.dp))
            if (video.durationText.isNotBlank()) {
                DurationOverlayTag(
                    text = video.durationText,
                    fontSize = 11.sp,
                    bg = Bg.copy(alpha = 0.82f),
                    modifier = Modifier.align(Alignment.BottomEnd).padding(horizontal = 14.dp, vertical = 10.dp),
                )
            }
        }
        PeekCardBody(
            title = video.title,
            titleSize = 18.sp,
            titleLineHeight = 22.sp,
            primaryLabel = "Add Video",
            primaryIcon = AddIcon,
            onPrimaryClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                model.addExternalVideoToLibrary(video, audioOnly = false)
                onDismiss()
            },
            secondaryActions = listOf(
                PeekSecondaryAction("Audio Only", AudioIcon) {
                    model.addExternalVideoToLibrary(video, audioOnly = true)
                    onDismiss()
                },
                PeekSecondaryAction("Copy Link", CopyIcon) {
                    copyText(video.watchUrl)
                    model.notice.value = "Link copied"
                    onDismiss()
                },
            ),
        ) {
            val meta = listOfNotNull(
                video.channelName.takeIf { it.isNotBlank() },
                video.publishedText.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            if (meta.isNotEmpty()) {
                Text(meta, color = Dim, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
private fun DiscoverAlbumPeekContent(
    model: AppModel,
    album: SuggestedAlbum,
    onDismiss: () -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    Column(modifier = Modifier.fillMaxWidth()) {
        PeekAlbumArtHeader(
            hue = normalizeHue(sleeveHash("${album.artist}-${album.title}")),
            onDismiss = onDismiss,
        ) {
            ExternalArtwork(
                url = album.artUrl,
                title = album.title,
                cornerRadius = 16.dp,
                modifier = Modifier.size(136.dp).shadow(18.dp, RoundedCornerShape(16.dp)),
            )
        }
        PeekCardBody(
            title = album.title,
            centered = true,
            primaryLabel = "Find Lossless",
            primaryIcon = SearchIcon,
            onPrimaryClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                onDismiss()
                model.openSoulseekSearch("${album.artist} ${album.title}".trim())
            },
            secondaryActions = listOf(
                PeekSecondaryAction("Explore Artist", MusicNoteIcon) {
                    onDismiss()
                    model.selectRoom(Room.Music, tab = 0)
                    model.setDiscoverTab(DiscoverTab.Music)
                    model.exploreSuggestedArtist(SuggestedArtist(name = album.artist, genre = "", artUrl = album.artUrl))
                },
            ),
        ) {
            val sub = listOfNotNull(
                album.artist.takeIf { it.isNotBlank() },
                album.year.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            if (sub.isNotEmpty()) {
                Text(sub, color = Dim, fontSize = 13.sp, textAlign = TextAlign.Center, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

private sealed interface PickCandidate {
    val stableKey: String
    data class LibVideo(val tile: LibraryTile) : PickCandidate {
        override val stableKey: String get() = "lib-v:${tile.key}"
    }
    data class LibAlbum(val album: LibraryTile) : PickCandidate {
        override val stableKey: String get() = "lib-a:${album.key}"
    }
    data class DiscCinema(val item: CinemaDiscoverItem) : PickCandidate {
        override val stableKey: String get() = "disc-c:${item.imdbId}"
    }
}

@Composable
fun TonightsPickDialog(
    model: AppModel,
    catalog: LibraryCatalog,
    onDismiss: () -> Unit,
    onOpenTitle: (String) -> Unit,
    onOpenAlbum: (String) -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val history by model.watchHistory.collectAsState()
    val cinemaData by model.cinemaDiscoverData.collectAsState()
    val cinemaLoading by model.cinemaDiscoverLoading.collectAsState()

    val hasLibraryContent = catalog.movies.isNotEmpty() ||
        catalog.series.isNotEmpty() ||
        catalog.albums.isNotEmpty() ||
        catalog.clips.isNotEmpty()

    LaunchedEffect(hasLibraryContent, cinemaData) {
        if (!hasLibraryContent && cinemaData == null && !cinemaLoading) model.loadCinemaDiscover("Popular")
    }

    val weightedPool: List<PickCandidate> = remember(catalog, history, cinemaData, hasLibraryContent) {
        if (hasLibraryContent) {
            buildList {
                for (tile in catalog.movies + catalog.series + catalog.clips) {
                    val watched = tile.items.any { item ->
                        val p = history[item.entry.key]
                        p != null && p.durationMs > 0L && (p.positionMs.toFloat() / p.durationMs) > 0.90f
                    }
                    repeat(1 + (if (!watched) 1 else 0) + (if (tile.allSaved) 1 else 0)) { add(PickCandidate.LibVideo(tile)) }
                }
                for (album in catalog.albums) {
                    repeat(1 + (if (album.allSaved) 1 else 0)) { add(PickCandidate.LibAlbum(album)) }
                }
            }
        } else {
            (cinemaData?.movies.orEmpty() + cinemaData?.series.orEmpty()).map { PickCandidate.DiscCinema(it) }
        }
    }

    val distinctKeys = remember(weightedPool) { weightedPool.map { it.stableKey }.toSet() }
    var currentPick by remember { mutableStateOf<PickCandidate?>(null) }

    fun rollNext(excludeKey: String?): PickCandidate? {
        if (weightedPool.isEmpty()) return null
        val pool = if (excludeKey != null && distinctKeys.size > 1) {
            weightedPool.filter { it.stableKey != excludeKey }.ifEmpty { weightedPool }
        } else weightedPool
        return pool[Random.nextInt(pool.size)]
    }

    LaunchedEffect(weightedPool) {
        val cur = currentPick
        if (cur == null || cur.stableKey !in distinctKeys) currentPick = rollNext(excludeKey = null)
    }

    PeekModalFrame(onDismiss = onDismiss, surfaceColor = CardElevated) {
        val pick = currentPick
        if (pick == null) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = "TONIGHT'S PICK",
                        color = BrandHover,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        letterSpacing = 1.5.sp,
                        modifier = Modifier.weight(1f),
                    )
                    PeekCloseCircle(onDismiss = onDismiss)
                }
                if (cinemaLoading) {
                    CircularProgressIndicator(color = Pearl, strokeWidth = 2.dp, modifier = Modifier.size(26.dp))
                    Text("Finding something great…", color = Dim, fontSize = 13.sp)
                } else {
                    Text("Add titles or explore Discover to roll a pick.", color = Dim, fontSize = 13.sp, textAlign = TextAlign.Center)
                    HeroPrimaryButton(
                        text = "Explore Discover",
                        icon = DiscoverIcon,
                        shape = PillShape,
                        onClick = {
                            onDismiss()
                            model.selectRoom(Room.Watch, tab = 0)
                        },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
                    )
                }
            }
        } else {
            AnimatedContent(
                targetState = pick,
                transitionSpec = {
                    (fadeIn(tween(180)) + scaleIn(initialScale = 0.94f, animationSpec = tween(200))) togetherWith fadeOut(tween(120))
                },
                label = "tonightsPickTransition",
            ) { active ->
                TonightsPickCardBody(
                    model = model,
                    pick = active,
                    history = history,
                    canRollAgain = distinctKeys.size > 1,
                    onRollAgain = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        currentPick = rollNext(excludeKey = active.stableKey)
                    },
                    onDismiss = onDismiss,
                    onOpenTitle = onOpenTitle,
                    onOpenAlbum = onOpenAlbum,
                )
            }
        }
    }
}

@Composable
private fun TonightsPickCardBody(
    model: AppModel,
    pick: PickCandidate,
    history: Map<String, WatchProgress>,
    canRollAgain: Boolean,
    onRollAgain: () -> Unit,
    onDismiss: () -> Unit,
    onOpenTitle: (String) -> Unit,
    onOpenAlbum: (String) -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val sourceLabel = if (pick is PickCandidate.DiscCinema) "From Discover" else "From your library"
    val imdbId = when (pick) {
        is PickCandidate.LibVideo -> pick.tile.imdb
        is PickCandidate.DiscCinema -> pick.item.imdbId
        is PickCandidate.LibAlbum -> null
    }
    val isSeries = when (pick) {
        is PickCandidate.LibVideo -> pick.tile.kind == LibraryKind.Series
        is PickCandidate.DiscCinema -> pick.item.kind == "series"
        is PickCandidate.LibAlbum -> false
    }
    val titleText = when (pick) {
        is PickCandidate.LibVideo -> pick.tile.title
        is PickCandidate.LibAlbum -> pick.album.album.ifBlank { pick.album.title }
        is PickCandidate.DiscCinema -> pick.item.title
    }
    val fallbackTitle = (pick as? PickCandidate.LibVideo)?.tile?.title
    val meta = if (pick is PickCandidate.LibAlbum) null else rememberTitleMeta(imdbId, fallbackTitle, isSeries, key = pick.stableKey)
    val artBitmap = rememberExternalBitmap(
        primaryUrl = when (pick) {
            is PickCandidate.LibVideo -> meta?.backdropUrl?.takeIf { it.isNotBlank() } ?: imdbBackdropUrl(pick.tile.imdb)
            is PickCandidate.DiscCinema -> meta?.backdropUrl?.takeIf { it.isNotBlank() }
                ?: pick.item.backdropUrl.takeIf { it.isNotBlank() }
                ?: imdbBackdropUrl(pick.item.imdbId)
            is PickCandidate.LibAlbum -> null
        },
        fallbackUrl = when (pick) {
            is PickCandidate.LibVideo -> meta?.posterUrl?.takeIf { it.isNotBlank() } ?: imdbPosterUrl(pick.tile.imdb)
            is PickCandidate.DiscCinema -> meta?.posterUrl?.takeIf { it.isNotBlank() }
                ?: pick.item.posterUrl.takeIf { it.isNotBlank() }
                ?: imdbPosterUrl(pick.item.imdbId)
            is PickCandidate.LibAlbum -> null
        },
    )

    Column(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 18.dp, end = 14.dp, top = 14.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("TONIGHT'S PICK", color = BrandHover, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 1.5.sp)
            Box(modifier = Modifier.clip(PillShape).background(CardBg).padding(horizontal = 8.dp, vertical = 2.dp)) {
                Text(sourceLabel, color = Dim, fontSize = 10.5.sp, fontWeight = FontWeight.Medium, maxLines = 1)
            }
            Spacer(Modifier.weight(1f))
            PeekCloseCircle(onDismiss = onDismiss)
        }

        when (pick) {
            is PickCandidate.LibAlbum -> {
                PeekAlbumArtHeader(
                    hue = pick.album.hue,
                    onDismiss = null,
                    bottomColor = CardElevated,
                    topPadding = 12.dp,
                    bottomPadding = 12.dp,
                ) {
                    AlbumSleeve(
                        hue = pick.album.hue,
                        seed = pick.album.seed,
                        monogramText = pick.album.monogramText,
                        artist = pick.album.artist,
                        albumName = titleText,
                        cornerRadius = 16.dp,
                        borderless = true,
                        fontSize = 30.sp,
                        modifier = Modifier.size(156.dp).shadow(18.dp, RoundedCornerShape(16.dp)),
                    )
                }
            }
            is PickCandidate.LibVideo, is PickCandidate.DiscCinema -> {
                val seed = if (pick is PickCandidate.LibVideo) pick.tile.seed else sleeveHash((pick as PickCandidate.DiscCinema).item.title)
                Box(modifier = Modifier.fillMaxWidth().height(176.dp).background(CardElevated)) {
                    AsyncBitmapBox(artBitmap, titleText, Modifier.fillMaxSize()) {
                        val hue = normalizeHue(seed)
                        Canvas(Modifier.fillMaxSize()) {
                            drawRect(Brush.verticalGradient(0.0f to Color.hsl(hue.toFloat(), 0.48f, 0.24f), 1.0f to CardElevated))
                        }
                    }
                    Canvas(Modifier.fillMaxSize()) {
                        drawRect(Brush.verticalGradient(0.0f to Color.Transparent, 0.62f to CardElevated.copy(alpha = 0.55f), 1.0f to CardElevated))
                    }
                }
            }
        }

        val synopsis = when (pick) {
            is PickCandidate.LibVideo -> meta?.description?.takeIf { it.isNotBlank() }
            is PickCandidate.DiscCinema -> meta?.description?.takeIf { it.isNotBlank() } ?: pick.item.description.takeIf { it.isNotBlank() }
            is PickCandidate.LibAlbum -> null
        }

        PeekCardBody(
            title = titleText,
            titleSize = 21.sp,
            topPadding = 8.dp,
            description = synopsis,
            descriptionMaxLines = 2,
            primaryLabel = if (pick is PickCandidate.DiscCinema) "Find on PearTube" else "Play Now",
            primaryIcon = if (pick is PickCandidate.DiscCinema) SearchIcon else PlayIcon,
            onPrimaryClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                onDismiss()
                when (pick) {
                    is PickCandidate.LibVideo -> {
                        val entry = primaryEntryForVideo(pick.tile, history)
                        if (entry != null) model.playEntry(entry) else onOpenTitle(pick.tile.key)
                    }
                    is PickCandidate.LibAlbum -> {
                        val tracks = model.catalog.value.asListed(pick.album.toTrackItems())
                        if (tracks.isNotEmpty()) model.music.playTrackList(tracks, -1, titleText, shuffleOn = false)
                        else onOpenAlbum(pick.album.key)
                    }
                    is PickCandidate.DiscCinema -> model.openSearchFor(pick.item.title, askRelays = true)
                }
            },
            secondaryActions = listOf(
                PeekSecondaryAction("Roll Again", DiceIcon, enabled = canRollAgain, containerColor = CardBg, onClick = onRollAgain),
                PeekSecondaryAction("Details", InfoIcon, containerColor = CardBg) {
                    onDismiss()
                    when (pick) {
                        is PickCandidate.LibVideo -> onOpenTitle(pick.tile.key)
                        is PickCandidate.LibAlbum -> onOpenAlbum(pick.album.key)
                        is PickCandidate.DiscCinema -> model.openSearchFor(pick.item.title, askRelays = false)
                    }
                },
            ),
        ) {
            when (pick) {
                is PickCandidate.LibVideo -> PeekMetadataLine(
                    year = meta?.year?.takeIf { it.isNotBlank() } ?: pick.tile.year,
                    runtime = meta?.runtime?.takeIf { it.isNotBlank() },
                    rating = meta?.rating?.takeIf { it.isNotBlank() },
                    fallback = tileFactsLine(pick.tile),
                )
                is PickCandidate.LibAlbum -> {
                    val sub = listOfNotNull(
                        pick.album.artist.takeIf { it.isNotBlank() },
                        plural(pick.album.items.size, "track", "tracks"),
                    ).joinToString(" · ")
                    Text(sub, color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                is PickCandidate.DiscCinema -> PeekMetadataLine(
                    year = meta?.year?.takeIf { it.isNotBlank() } ?: pick.item.year,
                    runtime = meta?.runtime?.takeIf { it.isNotBlank() } ?: pick.item.runtime,
                    rating = meta?.rating?.takeIf { it.isNotBlank() } ?: pick.item.rating,
                    fallback = if (isSeries) "TV Show" else "Movie",
                )
            }
        }
    }
}

@Composable
private fun PeekBackdropHeader(
    bitmap: ImageBitmap?,
    title: String,
    seed: Long,
    badgeText: String,
    badgeAccent: Boolean,
    onDismiss: () -> Unit,
) {
    val hue = normalizeHue(seed)
    Box(modifier = Modifier.fillMaxWidth().height(176.dp).background(CardElevated)) {
        if (bitmap != null) {
            Image(bitmap = bitmap, contentDescription = title, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
            Canvas(Modifier.fillMaxSize()) {
                drawRect(
                    Brush.verticalGradient(
                        0.0f to Bg.copy(alpha = 0.34f),
                        0.46f to Color.Transparent,
                        0.82f to CardBg.copy(alpha = 0.88f),
                        1.0f to CardBg,
                    ),
                )
            }
        } else {
            val glowA = Color.hsl(hue.toFloat(), 0.48f, 0.24f)
            val glowB = Color.hsl(((hue + 48) % 360).toFloat(), 0.54f, 0.14f)
            Canvas(Modifier.fillMaxSize()) {
                drawRect(Brush.verticalGradient(0.0f to glowA, 0.60f to glowB, 1.0f to CardBg))
                drawCircle(
                    brush = Brush.radialGradient(
                        0.0f to Color.hsl(((hue + 140) % 360).toFloat(), 0.62f, 0.46f, alpha = 0.24f),
                        1.0f to Color.Transparent,
                        center = Offset(size.width * 0.80f, size.height * 0.25f),
                        radius = size.width * 0.60f,
                    ),
                    radius = size.width * 0.60f,
                    center = Offset(size.width * 0.80f, size.height * 0.25f),
                )
            }
        }
        if (badgeText.isNotBlank()) {
            Row(
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(14.dp)
                    .clip(PillShape)
                    .background(Bg.copy(alpha = 0.72f))
                    .then(
                        if (badgeAccent) Modifier.border(0.75.dp, Accent.copy(alpha = 0.45f), PillShape)
                        else Modifier.border(StrokeHairline, OverVideoEdge, PillShape),
                    )
                    .padding(horizontal = 10.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(if (badgeAccent) Accent else Dim))
                Text(
                    text = badgeText,
                    color = if (badgeAccent) Accent else Dim,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        PeekCloseCircle(onDismiss = onDismiss, modifier = Modifier.align(Alignment.TopEnd).padding(14.dp))
    }
}

@Composable
private fun PeekCloseCircle(onDismiss: () -> Unit, modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .size(32.dp)
            .clip(CircleShape)
            .background(Bg.copy(alpha = 0.64f))
            .semantics { contentDescription = "Close" }
            .clickable(onClick = onDismiss),
        contentAlignment = Alignment.Center,
    ) {
        Icon(CloseIcon, null, tint = Ink, modifier = Modifier.size(16.dp))
    }
}

@Composable
private fun PeekMetadataLine(year: String?, runtime: String?, rating: String?, fallback: String) {
    val leadParts = listOfNotNull(year?.takeIf { it.isNotBlank() }, runtime?.takeIf { it.isNotBlank() })
    if (leadParts.isEmpty() && rating.isNullOrBlank()) {
        if (fallback.isNotBlank()) Text(fallback, color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        return
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        if (leadParts.isNotEmpty()) {
            Text(leadParts.joinToString(" · "), color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (!rating.isNullOrBlank()) {
            if (leadParts.isNotEmpty()) Text("·", color = Dim, fontSize = 13.sp)
            Text("★ $rating", color = Warn, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
        }
    }
}

@Composable
private fun PeekGlassPillButton(
    text: String,
    icon: ImageVector,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = Ink,
    enabled: Boolean = true,
    containerColor: Color = CardElevated,
) {
    val effectiveTint = if (enabled) tint else tint.copy(alpha = 0.45f)
    Row(
        modifier = modifier
            .heightIn(min = 38.dp)
            .clip(PillShape)
            .background(if (enabled) containerColor else containerColor.copy(alpha = 0.50f))
            .then(if (enabled) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 10.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, tint = effectiveTint, modifier = Modifier.size(15.dp))
        Spacer(Modifier.width(5.dp))
        Text(
            text = text,
            color = effectiveTint,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun mapToDiscoverGenre(genre: String): String {
    val trimmed = genre.trim()
    CINEMA_GENRES.firstOrNull { it.equals(trimmed, ignoreCase = true) }?.let { return it }
    return when (trimmed.lowercase()) {
        "science fiction", "sci-fi & fantasy", "scifi" -> "Sci-Fi"
        "action & adventure" -> "Action"
        else -> trimmed
    }
}
