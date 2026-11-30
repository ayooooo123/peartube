package com.peartube.receiver

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.foundation.focusGroup
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogEpisode
import com.peartube.app.Entry
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.VideoResumeInfo
import com.peartube.app.findStartedVideos
import com.peartube.app.nextEpisodeForSeries
import com.peartube.app.plural
import com.peartube.app.primaryEntryForVideo
import com.peartube.app.tileFactsLine
import com.peartube.app.trackName
import com.peartube.app.trackNo
import com.peartube.shared.QrCodeView
import com.peartube.shared.clock
import com.peartube.shared.formatBytes
import kotlinx.coroutines.delay
import java.util.Locale

private val DISCOVER_GENRES = listOf(
    "" to "All",
    "Action" to "Action",
    "Adventure" to "Adventure",
    "Comedy" to "Comedy",
    "Drama" to "Drama",
    "Sci-Fi" to "Sci-Fi",
    "Thriller" to "Thriller",
    "Horror" to "Horror",
    "Animation" to "Animation",
    "Documentary" to "Documentary",
)

@Composable
fun TvRootScreen(model: TvModel) {
    val navState by model.navState.collectAsState()
    val info by model.worker.info.collectAsState()
    val status by model.status.collectAsState()
    val notice by model.notice.collectAsState()
    val errorBanner by model.errorBanner.collectAsState()
    val musicState by model.musicState.collectAsState()
    val videoQueue by model.videoQueue.collectAsState()
    val externalPlayBusy by model.externalPlayBusy.collectAsState()
    val view = LocalView.current
    val tabFocusRequesters = remember { TvTab.entries.associateWith { FocusRequester() } }

    val contentFocusRequester = remember { FocusRequester() }
    var lastOverlay by remember { mutableStateOf(navState.overlay) }

    LaunchedEffect(Unit) {
        view.requestFocus()
        delay(80)
        runCatching { tabFocusRequesters[navState.activeTab]?.requestFocus() }
    }

    LaunchedEffect(navState.overlay, navState.currentRoute) {
        val overlayJustClosed = lastOverlay != TvOverlay.None && navState.overlay == TvOverlay.None
        lastOverlay = navState.overlay
        if (navState.overlay == TvOverlay.None) {
            delay(80)
            view.requestFocus()
            if (navState.currentRoute == TvRoute.Main && !overlayJustClosed) {
                runCatching { tabFocusRequesters[navState.activeTab]?.requestFocus() }
            } else {
                runCatching { contentFocusRequester.requestFocus() }
            }
        }
    }

    BackHandler(enabled = navState.overlay != TvOverlay.None || navState.backStack.size > 1 || navState.activeTab != TvTab.Home) {
        model.navigateBack()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(TvBg)
            .safeDrawingPadding(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .focusRequester(contentFocusRequester)
                .focusGroup()
                .focusProperties {
                    onEnter = {
                        if (navState.overlay != TvOverlay.None) cancelFocusChange()
                    }
                }
                .padding(horizontal = 28.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (navState.currentRoute == TvRoute.Main) {
                TvTopHomeBar(
                    activeTab = navState.activeTab,
                    tabFocusRequesters = tabFocusRequesters,
                    receiverInfo = info,
                    peerCount = status?.peers ?: info?.p2pPeers ?: 0L,
                    queuedCount = videoQueue.remainingCount,
                    onSelectTab = model::selectTab,
                    onOpenQueue = model::openVideoQueueOverlay,
                    onOpenCastQr = model::openCastQrOverlay,
                )
            }

            errorBanner?.let { err ->
                TvBanner(text = err, isError = true, onDismiss = model::clearErrorBanner)
            }
            notice?.let { msg ->
                TvBanner(text = msg, isError = false, onDismiss = model::clearNotice)
            }

            if (externalPlayBusy) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(TvBrandSoft)
                        .border(1.dp, TvBrand.copy(alpha = 0.5f), RoundedCornerShape(12.dp))
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    CircularProgressIndicator(color = TvAccent, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                    Text("Finding best stream…", color = TvInk, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                }
            }

            Box(Modifier.weight(1f).fillMaxWidth()) {
                when (val route = navState.currentRoute) {
                    TvRoute.Main -> when (navState.activeTab) {
                        TvTab.Home -> TvHomeScreen(model)
                        TvTab.Library -> TvLibraryScreen(model)
                        TvTab.Discover -> TvDiscoverScreen(model)
                        TvTab.Search -> TvSearchScreen(model)
                        TvTab.Providers -> TvProvidersScreen(model)
                        TvTab.Account -> TvAccountScreen(model)
                    }
                    is TvRoute.TitleDetail -> TvTitleDetailScreen(model, route)
                    is TvRoute.LibraryShowDetail -> TvLibraryShowDetailScreen(model, route.tileKey)
                    is TvRoute.LibraryVideoDetail -> TvLibraryVideoDetailScreen(model, route.tileKey)
                    is TvRoute.AlbumDetail -> TvAlbumDetailScreen(model, route.tileKey)
                    is TvRoute.ExternalVideo -> TvExternalVideoDetailScreen(model, route)
                    is TvRoute.CreatorChannel -> TvCreatorChannelScreen(model, route)
                }
            }

            if (musicState.isActive) {
                TvMusicMiniBar(
                    state = musicState,
                    onTogglePlay = model::toggleMusicPlayPause,
                    onPrev = model::prevMusicTrack,
                    onNext = model::nextMusicTrack,
                    onStop = model::stopMusic,
                )
            }
        }

        when (navState.overlay) {
            TvOverlay.None -> {}
            TvOverlay.CastQr -> TvCastQrOverlay(model = model, onDismiss = model::dismissOverlay)
            TvOverlay.SourcesPicker -> TvSourcesPickerOverlay(model = model)
            TvOverlay.VideoQueue -> TvVideoQueueOverlay(model = model, onDismiss = model::dismissOverlay)
            TvOverlay.PairJoin -> TvPairJoinOverlay(model = model)
            TvOverlay.PairApprove -> TvPairApproveOverlay(model = model)
            TvOverlay.VaultUnlock -> TvVaultUnlockOverlay(model = model)
            TvOverlay.PendingMigration -> TvPendingMigrationOverlay(model = model)
        }
    }
}

@Composable
private fun TvTopHomeBar(
    activeTab: TvTab,
    tabFocusRequesters: Map<TvTab, FocusRequester>,
    receiverInfo: TvReceiverInfo?,
    peerCount: Long,
    queuedCount: Int,
    onSelectTab: (TvTab) -> Unit,
    onOpenQueue: () -> Unit,
    onOpenCastQr: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(14.dp))
                .background(TvCard)
                .border(1.dp, TvLine, RoundedCornerShape(14.dp))
                .padding(horizontal = 14.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(Modifier.size(10.dp).clip(CircleShape).background(TvBrand))
            Text("PearTube", color = TvInk, fontSize = 16.sp, fontWeight = FontWeight.Bold)
        }

        TvTab.entries.forEach { tab ->
            val tabMod = tabFocusRequesters[tab]?.let { Modifier.focusRequester(it) } ?: Modifier
            TvFilterChip(
                label = tab.label,
                selected = activeTab == tab,
                onClick = { onSelectTab(tab) },
                modifier = tabMod,
            )
        }

        Spacer(Modifier.width(8.dp))

        if (queuedCount > 0) {
            TvFilterChip(
                label = "Up Next ($queuedCount)",
                selected = true,
                badgeDot = true,
                onClick = onOpenQueue,
            )
        }

        val castActive = receiverInfo?.mode != null
        val castLabel = buildString {
            append(if (castActive) "Cast Active" else "Cast Ready")
            if (peerCount > 0L) append(" · $peerCount peers")
        }
        TvFilterChip(
            label = castLabel,
            selected = castActive,
            badgeDot = true,
            onClick = onOpenCastQr,
        )
    }
}

@Composable
private fun TvHomeScreen(model: TvModel) {
    val catalog by model.catalog.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val discoverMovies by model.discoverItems.collectAsState()
    val discoverSeries by model.discoverTrendingSeries.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata
    val resumeItems = remember(catalog, watchHistory) {
        findStartedVideos(catalog.videos, watchHistory)
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(24.dp),
        contentPadding = PaddingValues(bottom = 24.dp),
    ) {
        item {
            TvHomeCinemaHero(
                resumeItem = resumeItems.firstOrNull(),
                discoverItem = discoverMovies.firstOrNull() ?: discoverSeries.firstOrNull(),
                libraryTile = catalog.videos.firstOrNull(),
                videoCount = catalog.videos.size,
                albumCount = catalog.albums.size,
                apiUrl = apiUrl,
                failClosed = failClosed,
                watchHistory = watchHistory,
                model = model,
            )
        }

        if (resumeItems.isNotEmpty()) {
            item {
                TvSectionHeader(title = "Continue Watching")
                Spacer(Modifier.height(10.dp))
                LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    items(resumeItems, key = { it.entry.key }) { item ->
                        TvResumeCard(
                            item = item,
                            apiUrl = apiUrl,
                            failClosed = failClosed,
                            onClick = {
                                if (item.tile.kind == LibraryKind.Series) {
                                    model.startLibrarySeriesQueue(item.tile, startEntry = item.entry, shuffle = false)
                                } else {
                                    model.playLibraryEntry(item.entry, item.tile.title)
                                }
                            },
                        )
                    }
                }
            }
        }

        if (catalog.tiles.isNotEmpty()) {
            item {
                TvSectionHeader(
                    title = "In Your Library",
                    trailing = {
                        TvFocusButton("Open Library", onClick = { model.selectTab(TvTab.Library) })
                    },
                )
                Spacer(Modifier.height(10.dp))
                LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    items(catalog.tiles.take(18), key = { it.key }) { tile ->
                        TvLibraryPosterCard(
                            tile = tile,
                            apiUrl = apiUrl,
                            failClosed = failClosed,
                            onClick = { model.openLibraryTile(tile) },
                        )
                    }
                }
            }
        }

        if (discoverMovies.isNotEmpty()) {
            item {
                TvSectionHeader(
                    title = "Trending Movies",
                    trailing = {
                        TvFocusButton("Browse All", onClick = {
                            model.setDiscoverFilter(type = "movie")
                            model.selectTab(TvTab.Discover)
                        })
                    },
                )
                Spacer(Modifier.height(10.dp))
                LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    items(discoverMovies.take(20), key = { "hm_${it.imdbId}" }) { item ->
                        TvCatalogPosterCard(
                            item = item,
                            apiUrl = apiUrl,
                            failClosed = failClosed,
                            onClick = {
                                model.openTitleDetail(
                                    imdbId = item.imdbId,
                                    type = item.type,
                                    fallbackTitle = item.title,
                                    year = item.year,
                                    posterUrl = item.poster,
                                    backdropUrl = item.backdrop,
                                )
                            },
                        )
                    }
                }
            }
        }

        if (discoverSeries.isNotEmpty()) {
            item {
                TvSectionHeader(
                    title = "Trending Series",
                    trailing = {
                        TvFocusButton("Browse Series", onClick = {
                            model.setDiscoverFilter(type = "series")
                            model.selectTab(TvTab.Discover)
                        })
                    },
                )
                Spacer(Modifier.height(10.dp))
                LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    items(discoverSeries.take(20), key = { "hs_${it.imdbId}" }) { item ->
                        TvCatalogPosterCard(
                            item = item,
                            apiUrl = apiUrl,
                            failClosed = failClosed,
                            onClick = {
                                model.openTitleDetail(
                                    imdbId = item.imdbId,
                                    type = item.type,
                                    fallbackTitle = item.title,
                                    year = item.year,
                                    posterUrl = item.poster,
                                    backdropUrl = item.backdrop,
                                )
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TvHomeCinemaHero(
    resumeItem: VideoResumeInfo?,
    discoverItem: CatalogBrowseItem?,
    libraryTile: LibraryTile?,
    videoCount: Int,
    albumCount: Int,
    apiUrl: String?,
    failClosed: Boolean,
    watchHistory: Map<String, com.peartube.app.WatchProgress>,
    model: TvModel,
) {
    val eyebrow: String
    val title: String
    val subtitle: String
    val backdropUrl: String
    val logoUrl: String
    val seed: Long
    val primaryLabel: String
    val onPrimary: () -> Unit
    val onDetails: (() -> Unit)?

    when {
        resumeItem != null -> {
            eyebrow = "CONTINUE WATCHING"
            title = resumeItem.tile.title
            val ep = resumeItem.entry.episodeLabel.takeIf { it.isNotBlank() }?.let { "$it · " }.orEmpty()
            subtitle = "${ep}Resume at ${clock(resumeItem.progress.positionMs)}"
            backdropUrl = TvImageCache.resolveBackdropUrl(null, resumeItem.tile.imdb, apiUrl, failClosed)
            logoUrl = TvImageCache.resolveLogoUrl(resumeItem.tile.imdb, apiUrl, failClosed)
            seed = resumeItem.tile.key.hashCode().toLong()
            primaryLabel = "Continue"
            onPrimary = {
                if (resumeItem.tile.kind == LibraryKind.Series) {
                    model.startLibrarySeriesQueue(resumeItem.tile, startEntry = resumeItem.entry, shuffle = false)
                } else {
                    model.playLibraryEntry(resumeItem.entry, resumeItem.tile.title)
                }
            }
            onDetails = { model.openLibraryTile(resumeItem.tile) }
        }
        discoverItem != null -> {
            eyebrow = if (discoverItem.type == "series") "TRENDING SERIES" else "FEATURED FILM"
            title = discoverItem.title
            subtitle = listOfNotNull(
                discoverItem.year?.takeIf { it > 0 }?.toString(),
                discoverItem.rating?.takeIf { it.isNotBlank() }?.let { "IMDb $it" },
                discoverItem.genres.take(2).joinToString(" · ").takeIf { it.isNotBlank() },
            ).joinToString(" · ").ifBlank { "Ready to stream on your TV" }
            backdropUrl = TvImageCache.resolveBackdropUrl(discoverItem.backdrop.ifBlank { discoverItem.poster }, discoverItem.imdbId, apiUrl, failClosed)
            logoUrl = TvImageCache.resolveLogoUrl(discoverItem.imdbId, apiUrl, failClosed)
            seed = discoverItem.imdbId.hashCode().toLong()
            primaryLabel = if (discoverItem.type == "series") "Episodes" else "Play"
            val openDetail = {
                model.openTitleDetail(
                    imdbId = discoverItem.imdbId,
                    type = discoverItem.type,
                    fallbackTitle = discoverItem.title,
                    year = discoverItem.year,
                    posterUrl = discoverItem.poster,
                    backdropUrl = discoverItem.backdrop,
                )
            }
            onPrimary = if (discoverItem.type == "series") {
                openDetail
            } else {
                {
                    model.playCatalogOrImdb(
                        id = discoverItem.id,
                        imdbId = discoverItem.imdbId,
                        type = discoverItem.type,
                        title = discoverItem.title,
                        year = discoverItem.year,
                    )
                }
            }
            onDetails = openDetail
        }
        libraryTile != null -> {
            eyebrow = "IN YOUR LIBRARY"
            title = libraryTile.title
            subtitle = tileFactsLine(libraryTile).ifBlank {
                "${plural(videoCount, "video", "videos")} · ${plural(albumCount, "album", "albums")} ready"
            }
            backdropUrl = TvImageCache.resolveBackdropUrl(null, libraryTile.imdb, apiUrl, failClosed)
            logoUrl = TvImageCache.resolveLogoUrl(libraryTile.imdb, apiUrl, failClosed)
            seed = libraryTile.key.hashCode().toLong()
            primaryLabel = "Play"
            onPrimary = {
                val entry = primaryEntryForVideo(libraryTile, watchHistory)
                if (entry != null) {
                    if (libraryTile.kind == LibraryKind.Series) {
                        model.startLibrarySeriesQueue(libraryTile, startEntry = entry, shuffle = false)
                    } else {
                        model.playLibraryEntry(entry, libraryTile.title)
                    }
                } else {
                    model.openLibraryTile(libraryTile)
                }
            }
            onDetails = { model.openLibraryTile(libraryTile) }
        }
        else -> {
            eyebrow = "PEARTUBE CINEMA"
            title = "Your decentralized living-room cinema"
            subtitle = "Browse Discover, pair your phone, or cast directly from any device on Wi-Fi."
            backdropUrl = ""
            logoUrl = ""
            seed = 7L
            primaryLabel = "Browse Discover"
            onPrimary = { model.selectTab(TvTab.Discover) }
            onDetails = null
        }
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(328.dp)
            .clip(RoundedCornerShape(22.dp))
            .background(TvSurface),
    ) {
        TvPosterImage(
            url = backdropUrl,
            fallbackTitle = title,
            monogram = "",
            seed = seed,
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize(),
        )
        Box(Modifier.fillMaxSize().background(TvHeroScrim))
        Box(Modifier.fillMaxSize().ditheredCubicScrim(TvBg, maxAlpha = 0.96f))

        Column(
            modifier = Modifier
                .align(Alignment.BottomStart)
                .fillMaxWidth(0.68f)
                .padding(horizontal = 28.dp, vertical = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = eyebrow,
                color = TvPearl.copy(alpha = 0.84f),
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = 1.6.sp,
            )
            TvClearLogo(logoUrl = logoUrl, fallbackTitle = title)
            Text(
                text = subtitle,
                color = TvInk.copy(alpha = 0.84f),
                fontSize = 15.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(2.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                TvFocusButton(primaryLabel, onClick = onPrimary, primary = true)
                if (onDetails != null && onDetails !== onPrimary) {
                    TvFocusButton("Details", onClick = onDetails)
                }
            }
        }
    }
}

@Composable
private fun TvLibraryScreen(model: TvModel) {
    val catalog by model.catalog.collectAsState()
    val filter by model.libraryFilter.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata

    val tiles = remember(catalog, filter) {
        when (filter) {
            TvLibraryFilter.Movies -> catalog.movies
            TvLibraryFilter.Shows -> catalog.series
            TvLibraryFilter.Clips -> catalog.clips
            TvLibraryFilter.Music -> catalog.albums
        }
    }

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TvLibraryFilter.entries.forEach { item ->
                val count = when (item) {
                    TvLibraryFilter.Movies -> catalog.movies.size
                    TvLibraryFilter.Shows -> catalog.series.size
                    TvLibraryFilter.Clips -> catalog.clips.size
                    TvLibraryFilter.Music -> catalog.albums.size
                }
                TvFilterChip(
                    label = "${item.label} ($count)",
                    selected = filter == item,
                    onClick = { model.setLibraryFilter(item) },
                )
            }
            Spacer(Modifier.weight(1f))
            TvFocusButton("Refresh", onClick = model::refreshCore)
        }

        if (tiles.isEmpty()) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(18.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("No ${filter.label.lowercase()} in your library yet", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    Text("Link your PearTube account or discover & save titles to watch here.", color = TvDim, fontSize = 14.sp)
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        TvFocusButton("Discover", onClick = { model.selectTab(TvTab.Discover) }, primary = true)
                        TvFocusButton("Account & Pairing", onClick = { model.selectTab(TvTab.Account) })
                    }
                }
            }
        } else {
            val rows = remember(tiles) { tiles.chunked(5) }
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                verticalArrangement = Arrangement.spacedBy(16.dp),
                contentPadding = PaddingValues(bottom = 24.dp),
            ) {
                itemsIndexed(rows, key = { idx, row -> "${filter.name}_${idx}_${row.firstOrNull()?.key}" }) { _, row ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        row.forEach { tile ->
                            TvLibraryPosterCard(
                                tile = tile,
                                apiUrl = apiUrl,
                                failClosed = failClosed,
                                modifier = Modifier.weight(1f),
                                onClick = { model.openLibraryTile(tile) },
                            )
                        }
                        repeat(5 - row.size) {
                            Spacer(Modifier.weight(1f))
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TvDiscoverScreen(model: TvModel) {
    val discoverType by model.discoverType.collectAsState()
    val discoverList by model.discoverList.collectAsState()
    val discoverGenre by model.discoverGenre.collectAsState()
    val items by model.discoverItems.collectAsState()
    val busy by model.discoverBusy.collectAsState()
    val error by model.discoverError.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TvFilterChip(
                label = "Movies",
                selected = discoverType == "movie",
                onClick = { model.setDiscoverFilter(type = "movie") },
            )
            TvFilterChip(
                label = "TV Shows",
                selected = discoverType == "series",
                onClick = { model.setDiscoverFilter(type = "series") },
            )
            TvFilterChip(
                label = "Videos",
                selected = discoverType == "videos",
                onClick = { model.setDiscoverFilter(type = "videos") },
            )
            if (discoverType != "videos") {
                Spacer(Modifier.width(8.dp))
                TvFilterChip(
                    label = "Top",
                    selected = discoverList == "top",
                    onClick = { model.setDiscoverFilter(list = "top") },
                )
                TvFilterChip(
                    label = "Popular",
                    selected = discoverList == "popular",
                    onClick = { model.setDiscoverFilter(list = "popular") },
                )
                Spacer(Modifier.width(8.dp))
                TvFocusButton("Reload", onClick = model::refreshCatalogBrowse, busy = busy)
            }
        }

        if (discoverType == "videos") {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                TvDiscoverVideosContent(model)
            }
            return
        }

        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            DISCOVER_GENRES.forEach { (id, label) ->
                TvFilterChip(
                    label = label,
                    selected = discoverGenre == id,
                    onClick = { model.setDiscoverFilter(genre = id) },
                )
            }
        }

        error?.let { err ->
            TvBanner(text = err, isError = true)
        }

        if (busy && items.isEmpty()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = TvAccent)
            }
        } else if (items.isEmpty()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("No catalog items available", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    Text("Check network settings or search directly in Search.", color = TvDim, fontSize = 14.sp)
                }
            }
        } else {
            val rows = remember(items) { items.chunked(5) }
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                verticalArrangement = Arrangement.spacedBy(16.dp),
                contentPadding = PaddingValues(bottom = 24.dp),
            ) {
                itemsIndexed(rows, key = { idx, row -> "disc_${idx}_${row.firstOrNull()?.imdbId}" }) { _, row ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        row.forEach { item ->
                            TvCatalogPosterCard(
                                item = item,
                                apiUrl = apiUrl,
                                failClosed = failClosed,
                                modifier = Modifier.weight(1f),
                                onClick = {
                                    model.openTitleDetail(
                                        imdbId = item.imdbId,
                                        type = item.type,
                                        fallbackTitle = item.title,
                                        year = item.year,
                                        posterUrl = item.poster,
                                        backdropUrl = item.backdrop,
                                    )
                                },
                            )
                        }
                        repeat(5 - row.size) {
                            Spacer(Modifier.weight(1f))
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TvSearchScreen(model: TvModel) {
    val query by model.searchQuery.collectAsState()
    val catalog by model.catalog.collectAsState()
    val catSearch by model.catalogSearch.collectAsState()
    val searchExternalVideos by model.searchExternalVideos.collectAsState()
    val searchExternalCreators by model.searchExternalCreators.collectAsState()
    val globalSearch by model.globalSearch.collectAsState()
    val extConfig by model.externalConfig.collectAsState()
    val resolvingId by model.resolvingCandidateId.collectAsState()
    val savingId by model.savingCandidateId.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata
    val homeRelayConfigured = extConfig?.capabilities?.homeRelayConfigured == true || catSearch.homeRelayConfigured

    val localTiles = remember(catalog, query) { TvStateLogic.filterLibraryTiles(catalog, query) }
    val localTracks = remember(catalog, query) { TvStateLogic.filterLibraryTracks(catalog, query) }
    val directVideoMatch = remember(query) { TvStateLogic.detectDirectExternalVideoUrl(query) }

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TvTextField(
                value = query,
                onValueChange = model::updateSearchQuery,
                placeholder = "Search movies, shows, channels, videos, or paste a YouTube/Rumble/Odysee/PeerTube link…",
                imeAction = ImeAction.Search,
                onSubmit = {
                    val direct = TvStateLogic.detectDirectExternalVideoUrl(query)
                    if (direct != null) {
                        model.openExternalVideo(url = direct.url, source = direct.source)
                    } else {
                        model.submitSearch(query)
                    }
                },
                modifier = Modifier.weight(1f),
            )
            if (directVideoMatch != null) {
                TvFocusButton(
                    label = "Watch video",
                    onClick = {
                        model.openExternalVideo(
                            url = directVideoMatch.url,
                            source = directVideoMatch.source,
                        )
                    },
                    primary = true,
                )
            }
            TvFocusButton(
                label = "Search All",
                onClick = { model.submitSearch(query) },
                primary = directVideoMatch == null,
                busy = catSearch.busy || catSearch.externalBusy,
            )
            if (query.isNotBlank()) {
                TvFocusButton(
                    label = "Clear",
                    onClick = { model.updateSearchQuery("") },
                )
            }
        }

        if (apiUrl.isNullOrBlank()) {
            TvBanner(text = "Local engine is starting… search results will appear once ready.", isError = false)
        } else {
            catSearch.error?.takeIf { it.isNotBlank() }?.let { err ->
                TvBanner(text = err, isError = true)
            }
        }

        if (directVideoMatch != null) {
            TvDirectVideoUrlCard(
                match = directVideoMatch,
                onWatch = {
                    model.openExternalVideo(
                        url = directVideoMatch.url,
                        source = directVideoMatch.source,
                    )
                },
            )
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(20.dp),
            contentPadding = PaddingValues(bottom = 24.dp),
        ) {
            if (localTiles.isNotEmpty()) {
                item {
                    TvSectionHeader("In Your Library (${localTiles.size})")
                    Spacer(Modifier.height(10.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        items(localTiles.take(15), key = { "sl_${it.key}" }) { tile ->
                            TvLibraryPosterCard(
                                tile = tile,
                                apiUrl = apiUrl,
                                failClosed = failClosed,
                                onClick = { model.openLibraryTile(tile) },
                            )
                        }
                    }
                }
            }

            if (localTracks.isNotEmpty()) {
                item {
                    TvSectionHeader("Tracks (${localTracks.size})")
                    Spacer(Modifier.height(8.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        localTracks.take(8).forEach { row ->
                            val idx = row.album.items.indexOfFirst { it.entry.key == row.entry.key }.coerceAtLeast(0)
                            TvFocusableCard(onClick = { model.playAlbumTracks(row.album, idx) }) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f)) {
                                        Text(row.name, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                                        Text("${row.artist} · ${row.albumName}", color = TvDim, fontSize = 13.sp)
                                    }
                                    TvBadge("Play Track", color = TvAccent, background = TvAccentSoft)
                                }
                            }
                        }
                    }
                }
            }

            val catalogHits = (catSearch.movies + catSearch.series).distinctBy { "${it.type}:${it.imdbId}" }
            if (catalogHits.isNotEmpty()) {
                item {
                    TvSectionHeader("Discover Catalog (${catalogHits.size})")
                    Spacer(Modifier.height(10.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        items(catalogHits.take(20), key = { "sc_${it.type}_${it.imdbId}" }) { item ->
                            TvCatalogPosterCard(
                                item = item,
                                apiUrl = apiUrl,
                                failClosed = failClosed,
                                onClick = {
                                    model.openTitleDetail(
                                        imdbId = item.imdbId,
                                        type = item.type,
                                        fallbackTitle = item.title,
                                        year = item.year,
                                        posterUrl = item.poster,
                                        backdropUrl = item.backdrop,
                                    )
                                },
                            )
                        }
                    }
                }
            }

            if (searchExternalCreators.isNotEmpty()) {
                item {
                    TvSectionHeader(
                        title = "Channels (${searchExternalCreators.size})",
                        subtitle = "YouTube, Rumble, Odysee, PeerTube",
                    )
                    Spacer(Modifier.height(10.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        items(searchExternalCreators, key = { "sec_${it.source}_${it.id}_${it.url}" }) { creator ->
                            TvCreatorChannelCard(
                                creator = creator,
                                apiUrl = apiUrl,
                                onClick = {
                                    model.openCreatorChannel(
                                        url = creator.url,
                                        source = creator.source,
                                        fallbackName = creator.displayName,
                                        creatorId = creator.id,
                                    )
                                },
                            )
                        }
                    }
                }
            }

            if (searchExternalVideos.isNotEmpty()) {
                item {
                    TvSectionHeader(
                        title = "External Videos (${searchExternalVideos.size})",
                        subtitle = "YouTube, Rumble, Odysee, PeerTube",
                    )
                    Spacer(Modifier.height(10.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        items(searchExternalVideos, key = { "sev_${it.id}_${it.url}" }) { item ->
                            TvExternalVideoCard(
                                item = item,
                                apiUrl = apiUrl,
                                modifier = Modifier.width(290.dp),
                                onClick = {
                                    model.openExternalVideo(
                                        url = item.url,
                                        source = item.source,
                                        fallbackTitle = item.title,
                                    )
                                },
                            )
                        }
                    }
                }
            }

            if (catSearch.externalCandidates.isNotEmpty()) {
                val tvDebridCount = extConfig?.capabilities?.debridCount ?: 0
                item {
                    TvSectionHeader("Streams & Magnets (${catSearch.externalCandidates.size})")
                    Spacer(Modifier.height(8.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        catSearch.externalCandidates.take(15).forEach { cand ->
                            val localTorrentOnly = cand.kind.equals("magnet", ignoreCase = true) && !cand.cached && tvDebridCount == 0
                            val canSaveRelay = homeRelayConfigured && !localTorrentOnly
                            TvExternalCandidateRow(
                                candidate = cand,
                                resolving = resolvingId == cand.id,
                                saving = savingId == cand.id,
                                homeRelayConfigured = canSaveRelay,
                                onPlay = { model.playExternalCandidate(cand, usePickerTarget = false) },
                                onSaveLocal = { model.saveExternalCandidate(cand, target = "local", usePickerTarget = false) },
                                onSaveRelay = if (canSaveRelay) {
                                    { model.saveExternalCandidate(cand, target = "relay", usePickerTarget = false) }
                                } else null,
                            )
                        }
                    }
                }
            }

            if (globalSearch.rows.isNotEmpty()) {
                item {
                    TvSectionHeader("PearTube Network (${globalSearch.rows.size})")
                    Spacer(Modifier.height(8.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        globalSearch.rows.take(15).forEach { hit ->
                            TvFocusableCard(onClick = { model.playGlobalHit(hit) }) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(hit.title, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text("${formatBytes(hit.size)} · ${plural(hit.relays, "relay", "relays")}", color = TvDim, fontSize = 13.sp)
                                    }
                                    TvBadge("Stream P2P", color = TvAccent, background = TvAccentSoft)
                                }
                            }
                        }
                    }
                }
            }

            if (query.trim().length >= 2 &&
                directVideoMatch == null &&
                !catSearch.busy && !globalSearch.busy &&
                localTiles.isEmpty() && localTracks.isEmpty() && catalogHits.isEmpty() &&
                searchExternalCreators.isEmpty() && searchExternalVideos.isEmpty() &&
                catSearch.externalCandidates.isEmpty() && globalSearch.rows.isEmpty()
            ) {
                item {
                    Box(
                        Modifier.fillMaxWidth().padding(vertical = 32.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text("No results for \"$query\"", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                            Text("Press Search All to query configured external indexers as well.", color = TvDim, fontSize = 14.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TvTitleDetailScreen(model: TvModel, route: TvRoute.TitleDetail) {
    val detailState by model.titleDetailState.collectAsState()
    val catalog by model.catalog.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata

    val detail = detailState.detail
    val title = detail?.title ?: route.fallbackTitle.ifBlank { "Loading title…" }
    val year = detail?.year ?: route.year
    val type = detail?.type ?: route.type
    val isSeries = type.equals("series", ignoreCase = true)
    val posterUrl = TvImageCache.resolvePosterUrl(detail?.poster ?: route.posterUrl, route.imdbId, apiUrl, failClosed)
    val localTile = route.localTileKey?.let { catalog.tileByKey(it) }
        ?: catalog.videos.firstOrNull { !it.imdb.isNullOrBlank() && it.imdb.equals(route.imdbId, ignoreCase = true) }

    val sortedEpisodes = remember(detail?.episodes) {
        TvStateLogic.sortCatalogEpisodes(detail?.episodes.orEmpty())
    }
    val showQueueItems = remember(route.imdbId, title, year, sortedEpisodes, localTile) {
        if (!isSeries) {
            emptyList()
        } else if (sortedEpisodes.isNotEmpty()) {
            TvStateLogic.buildCatalogSeriesQueue(
                imdbId = route.imdbId,
                showTitle = title,
                year = year,
                episodes = sortedEpisodes,
                localTile = localTile,
            )
        } else {
            localTile?.let { TvStateLogic.buildLibrarySeriesQueue(it) }.orEmpty()
        }
    }
    val resumeLocalEp = remember(localTile, watchHistory, isSeries) {
        if (isSeries && localTile != null) nextEpisodeForSeries(localTile, watchHistory) else null
    }
    val isSeriesResumePartial = resumeLocalEp != null && watchHistory[resumeLocalEp.key]?.partial == true
    val seriesStartIdx = remember(showQueueItems, resumeLocalEp) {
        if (resumeLocalEp == null) {
            0
        } else {
            showQueueItems.indexOfFirst {
                it.entry?.key == resumeLocalEp.key ||
                    (it.season == resumeLocalEp.season && it.episode == resumeLocalEp.episode)
            }.coerceAtLeast(0)
        }
    }

    val seasons = remember(sortedEpisodes, localTile) {
        if (sortedEpisodes.isNotEmpty()) {
            sortedEpisodes.map { it.season }.distinct().sorted()
        } else {
            localTile?.let { TvStateLogic.sortLibraryEpisodes(it).mapNotNull { e -> e.season }.distinct().sorted() }.orEmpty()
        }
    }
    var selectedSeason by remember(route.imdbId, seasons) {
        mutableIntStateOf(resumeLocalEp?.season?.takeIf { it in seasons } ?: seasons.firstOrNull() ?: 1)
    }
    val primaryActionFocus = remember { FocusRequester() }
    LaunchedEffect(route) {
        delay(60)
        runCatching { primaryActionFocus.requestFocus() }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(18.dp),
        contentPadding = PaddingValues(bottom = 28.dp),
    ) {
        item {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(22.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(22.dp))
                    .padding(24.dp),
                horizontalArrangement = Arrangement.spacedBy(24.dp),
                verticalAlignment = Alignment.Top,
            ) {
                TvPosterImage(
                    url = posterUrl,
                    fallbackTitle = title,
                    monogram = title.take(2).uppercase(),
                    seed = route.imdbId.hashCode().toLong(),
                    thumbLookupKey = route.imdbId,
                    modifier = Modifier
                        .width(190.dp)
                        .aspectRatio(2f / 3f)
                        .clip(RoundedCornerShape(16.dp)),
                )

                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        TvBadge(if (isSeries) "SERIES" else "MOVIE", color = TvBrand, background = TvBrandSoft)
                        if (detail?.inLibrary == true || localTile != null) {
                            TvBadge("In Library", color = TvAccent, background = TvAccentSoft)
                        }
                        if (detail?.savedLocally == true || localTile?.allSaved == true) {
                            TvBadge("Saved Locally", color = TvInfo, background = TvInfoSoft)
                        }
                    }
                    Text(title, color = TvInk, fontSize = 30.sp, fontWeight = FontWeight.Bold)
                    val metaLine = listOfNotNull(
                        year?.toString(),
                        detail?.runtime?.takeIf { it.isNotBlank() },
                        detail?.rating?.takeIf { it.isNotBlank() }?.let { "IMDb $it" },
                        detail?.genres?.takeIf { it.isNotEmpty() }?.joinToString(" · "),
                    ).joinToString(" · ")
                    if (metaLine.isNotBlank()) {
                        Text(metaLine, color = TvDim, fontSize = 14.sp)
                    }
                    if (!detail?.description.isNullOrBlank()) {
                        Text(detail?.description.orEmpty(), color = TvInk.copy(alpha = 0.88f), fontSize = 15.sp, lineHeight = 22.sp, maxLines = 4, overflow = TextOverflow.Ellipsis)
                    }
                    if (!detail?.cast.isNullOrEmpty()) {
                        Text("Cast: ${detail?.cast?.take(6)?.joinToString(", ")}", color = TvDim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(top = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        val startItem = showQueueItems.getOrNull(seriesStartIdx)
                        val playSeason = if (isSeries) startItem?.season ?: sortedEpisodes.firstOrNull()?.season ?: 1 else null
                        val playEpisode = if (isSeries) startItem?.episode ?: sortedEpisodes.firstOrNull()?.episode ?: 1 else null
                        val localMovieEntry = if (!isSeries) localTile?.items?.firstOrNull()?.entry else null
                        val isMovieResumePartial = localMovieEntry != null && watchHistory[localMovieEntry.key]?.partial == true
                        val primaryLabel = when {
                            isSeries && playSeason != null && playEpisode != null -> {
                                val verb = if (isSeriesResumePartial) "Continue" else "Play"
                                "$verb S%02dE%02d".format(Locale.ROOT, playSeason, playEpisode)
                            }
                            isMovieResumePartial -> "Continue"
                            else -> "Play"
                        }
                        TvFocusButton(
                            label = primaryLabel,
                            primary = true,
                            modifier = Modifier.focusRequester(primaryActionFocus),
                            onClick = {
                                if (isSeries && showQueueItems.isNotEmpty()) {
                                    model.startVideoQueue(
                                        items = showQueueItems,
                                        startIndex = seriesStartIdx,
                                        shuffle = false,
                                        label = title,
                                    )
                                } else if (localMovieEntry != null) {
                                    model.playLibraryEntry(localMovieEntry, title)
                                } else {
                                    model.playCatalogOrImdb(
                                        id = detail?.id ?: "imdb:${route.imdbId}",
                                        imdbId = route.imdbId,
                                        type = type,
                                        title = title,
                                        year = year,
                                        season = playSeason,
                                        episode = playEpisode,
                                    )
                                }
                            },
                        )
                        if (isSeries && showQueueItems.size > 1) {
                            TvFocusButton(
                                label = "Shuffle",
                                accent = TvAccent,
                                onClick = {
                                    model.startVideoQueue(
                                        items = showQueueItems,
                                        startIndex = 0,
                                        shuffle = true,
                                        label = title,
                                    )
                                },
                            )
                        }
                        if (!isSeries) {
                            TvFocusButton(
                                label = "Queue",
                                onClick = {
                                    model.enqueueVideo(
                                        TvVideoQueueItem.fromCatalogMovie(
                                            imdbId = route.imdbId,
                                            id = detail?.id ?: "imdb:${route.imdbId}",
                                            title = title,
                                            year = year,
                                            localEntry = localMovieEntry,
                                        ),
                                    )
                                },
                            )
                        }
                        TvFocusButton(
                            label = "Sources / Versions",
                            onClick = {
                                model.openSourcesPicker(
                                    id = detail?.id ?: "imdb:${route.imdbId}",
                                    imdbId = route.imdbId,
                                    type = type,
                                    title = title,
                                    year = year,
                                    season = playSeason,
                                    episode = playEpisode,
                                )
                            },
                        )
                        TvFocusButton(
                            label = "Back",
                            onClick = { model.navigateBack() },
                        )
                    }
                }
            }
        }

        if (detailState.busy) {
            item {
                Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = TvAccent)
                }
            }
        }

        detailState.error?.let { err ->
            item { TvBanner(text = err, isError = true) }
        }

        if (isSeries && sortedEpisodes.isNotEmpty()) {
            item {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Seasons:", color = TvDim, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(end = 6.dp))
                    seasons.forEach { s ->
                        TvFilterChip(
                            label = "Season $s",
                            selected = selectedSeason == s,
                            onClick = { selectedSeason = s },
                        )
                    }
                }
            }
            val seasonEpisodes = sortedEpisodes.filter { it.season == selectedSeason }
            items(seasonEpisodes, key = { "${it.season}_${it.episode}_${it.id}" }) { ep ->
                val epQueueIdx = showQueueItems.indexOfFirst { it.season == ep.season && it.episode == ep.episode }
                val epQueueItem = showQueueItems.getOrNull(epQueueIdx)
                    ?: TvVideoQueueItem.fromCatalogEpisode(
                        imdbId = route.imdbId,
                        showTitle = title,
                        year = year,
                        ep = ep,
                    )
                TvCatalogEpisodeRow(
                    ep = ep,
                    onPlay = {
                        if (showQueueItems.isNotEmpty() && epQueueIdx >= 0) {
                            model.startVideoQueue(
                                items = showQueueItems,
                                startIndex = epQueueIdx,
                                shuffle = false,
                                label = title,
                            )
                        } else {
                            model.playCatalogOrImdb(
                                id = ep.id,
                                imdbId = route.imdbId,
                                type = "series",
                                title = title,
                                year = year,
                                season = ep.season,
                                episode = ep.episode,
                            )
                        }
                    },
                    onQueue = { model.enqueueVideo(epQueueItem) },
                    onSources = {
                        model.openSourcesPicker(
                            id = ep.id,
                            imdbId = route.imdbId,
                            type = "series",
                            title = title,
                            year = year,
                            season = ep.season,
                            episode = ep.episode,
                        )
                    },
                )
            }
        } else if (isSeries && localTile != null && showQueueItems.isNotEmpty()) {
            if (seasons.size > 1) {
                item {
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("Seasons:", color = TvDim, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(end = 6.dp))
                        seasons.forEach { s ->
                            TvFilterChip(
                                label = "Season $s",
                                selected = selectedSeason == s,
                                onClick = { selectedSeason = s },
                            )
                        }
                    }
                }
            }
            val localSeasonItems = if (seasons.isEmpty()) showQueueItems else showQueueItems.filter { it.season == selectedSeason }
            items(localSeasonItems, key = { it.entry?.key ?: it.queueItemId }) { qItem ->
                val e = qItem.entry
                val epIdx = showQueueItems.indexOfFirst { it.entry?.key == e?.key }.coerceAtLeast(0)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(TvCard)
                        .border(1.dp, TvLine, RoundedCornerShape(14.dp))
                        .padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(qItem.title, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        if (e != null) {
                            Text(formatBytes(e.size), color = TvDim, fontSize = 13.sp)
                        }
                    }
                    TvFocusButton("Queue", onClick = { model.enqueueVideo(qItem) })
                    TvFocusButton(
                        label = "Play",
                        primary = true,
                        onClick = {
                            model.startVideoQueue(
                                items = showQueueItems,
                                startIndex = epIdx,
                                shuffle = false,
                                label = title,
                            )
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun TvCatalogEpisodeRow(
    ep: CatalogEpisode,
    onPlay: () -> Unit,
    onQueue: () -> Unit,
    onSources: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(TvCard)
            .border(1.dp, TvLine, RoundedCornerShape(14.dp))
            .padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                TvBadge(ep.codeLabel, color = TvBrand, background = TvBrandSoft)
                if (ep.inLibrary) {
                    TvBadge("In Library", color = TvAccent, background = TvAccentSoft)
                }
                Text(ep.title, color = TvInk, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (ep.overview.isNotBlank()) {
                Text(ep.overview, color = TvDim, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        TvFocusButton("Queue", onClick = onQueue)
        TvFocusButton("Sources", onClick = onSources)
        TvFocusButton("Play", primary = true, onClick = onPlay)
    }
}

@Composable
private fun TvLibraryShowDetailScreen(model: TvModel, tileKey: String) {
    val catalog by model.catalog.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val tile = catalog.tileByKey(tileKey)
    val primaryActionFocus = remember { FocusRequester() }

    LaunchedEffect(tileKey, tile != null) {
        delay(60)
        runCatching { primaryActionFocus.requestFocus() }
    }

    if (tile == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            TvFocusButton(
                label = "Back",
                onClick = { model.navigateBack() },
                modifier = Modifier.focusRequester(primaryActionFocus),
            )
        }
        return
    }

    val sortedEntries = remember(tile) { TvStateLogic.sortLibraryEpisodes(tile) }
    val showQueueItems = remember(tile) { TvStateLogic.buildLibrarySeriesQueue(tile) }
    val seasons = remember(sortedEntries) { sortedEntries.mapNotNull { it.season }.distinct().sorted() }
    val nextEp = remember(tile, watchHistory) { nextEpisodeForSeries(tile, watchHistory) }
    val isResumePartial = nextEp != null && watchHistory[nextEp.key]?.partial == true
    var selectedSeason by remember(tile.key, seasons) {
        mutableIntStateOf(nextEp?.season?.takeIf { it in seasons } ?: seasons.firstOrNull() ?: 1)
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        contentPadding = PaddingValues(bottom = 24.dp),
    ) {
        item {
            TvSectionHeader(
                title = tile.title,
                subtitle = tileFactsLine(tile),
                trailing = {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        nextEp?.let { ep ->
                            val verb = if (isResumePartial) "Continue" else "Play"
                            TvFocusButton(
                                label = "$verb ${ep.episodeLabel}",
                                primary = true,
                                modifier = Modifier.focusRequester(primaryActionFocus),
                                onClick = {
                                    model.startLibrarySeriesQueue(tile, startEntry = ep, shuffle = false)
                                },
                            )
                        }
                        if (showQueueItems.size > 1) {
                            TvFocusButton("Shuffle", accent = TvAccent, onClick = {
                                model.startLibrarySeriesQueue(tile, shuffle = true)
                            })
                        }
                        TvFocusButton(
                            label = "Back",
                            onClick = { model.navigateBack() },
                            modifier = if (nextEp == null) Modifier.focusRequester(primaryActionFocus) else Modifier,
                        )
                    }
                },
            )
        }
        if (seasons.size > 1) {
            item {
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    seasons.forEach { s ->
                        TvFilterChip("Season $s", selected = selectedSeason == s, onClick = { selectedSeason = s })
                    }
                }
            }
        }
        val entriesForSeason = if (seasons.isEmpty()) sortedEntries else sortedEntries.filter { it.season == selectedSeason }
        items(entriesForSeason, key = { it.key }) { e ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(14.dp))
                    .padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("${e.episodeLabel} · ${e.title}", color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                    Text(formatBytes(e.size), color = TvDim, fontSize = 13.sp)
                }
                TvFocusButton("Queue", onClick = {
                    model.enqueueVideo(
                        TvVideoQueueItem.fromLibraryEntry(
                            entry = e,
                            titleOverride = "${tile.title} · ${e.episodeLabel}",
                            subtitle = "${e.episodeLabel} · Library",
                        ),
                    )
                })
                TvFocusButton("Play", primary = true, onClick = {
                    model.startLibrarySeriesQueue(tile, startEntry = e, shuffle = false)
                })
            }
        }
    }
}

@Composable
private fun TvLibraryVideoDetailScreen(model: TvModel, tileKey: String) {
    val catalog by model.catalog.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata
    val tile = catalog.tileByKey(tileKey)
    val primaryActionFocus = remember { FocusRequester() }

    LaunchedEffect(tileKey, tile != null) {
        delay(60)
        runCatching { primaryActionFocus.requestFocus() }
    }

    if (tile == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            TvFocusButton(
                label = "Back",
                onClick = { model.navigateBack() },
                modifier = Modifier.focusRequester(primaryActionFocus),
            )
        }
        return
    }

    val primary = remember(tile, watchHistory) { primaryEntryForVideo(tile, watchHistory) }
    val isPartial = primary != null && watchHistory[primary.key]?.partial == true
    val posterUrl = remember(tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolvePosterUrl(null, tile.imdb, apiUrl, failClosed)
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
        contentPadding = PaddingValues(bottom = 24.dp),
    ) {
        item {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(22.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(22.dp))
                    .padding(24.dp),
                horizontalArrangement = Arrangement.spacedBy(24.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TvPosterImage(
                    url = posterUrl,
                    fallbackTitle = tile.title,
                    monogram = tile.monogramText,
                    seed = tile.seed,
                    thumbLookupKey = tile.imdb ?: tile.key,
                    modifier = Modifier
                        .width(170.dp)
                        .aspectRatio(2f / 3f)
                        .clip(RoundedCornerShape(16.dp)),
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TvBadge(
                            text = if (tile.kind == LibraryKind.Movie) "MOVIE" else "VIDEO",
                            color = TvBrand,
                            background = TvBrandSoft,
                        )
                        if (tile.allSaved) {
                            TvBadge("Saved Locally", color = TvAccent, background = TvAccentSoft)
                        }
                    }
                    Text(tile.title, color = TvInk, fontSize = 28.sp, fontWeight = FontWeight.Bold)
                    Text(tileFactsLine(tile), color = TvDim, fontSize = 14.sp)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(top = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        primary?.let { entry ->
                            TvFocusButton(
                                label = if (isPartial) "Continue" else "Play",
                                primary = true,
                                modifier = Modifier.focusRequester(primaryActionFocus),
                                onClick = { model.playLibraryEntry(entry, tile.title) },
                            )
                            TvFocusButton(
                                label = "Queue",
                                onClick = {
                                    model.enqueueVideo(
                                        TvVideoQueueItem.fromLibraryEntry(
                                            entry = entry,
                                            titleOverride = tile.title,
                                        ),
                                    )
                                },
                            )
                        }
                        TvFocusButton(
                            label = "Back",
                            onClick = { model.navigateBack() },
                            modifier = if (primary == null) Modifier.focusRequester(primaryActionFocus) else Modifier,
                        )
                    }
                }
            }
        }
        if (tile.items.size > 1) {
            item { TvSectionHeader("Versions (${tile.items.size})") }
            items(tile.items, key = { it.entry.key }) { item ->
                val e = item.entry
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(TvCard)
                        .border(1.dp, TvLine, RoundedCornerShape(14.dp))
                        .padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(e.title, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        Text(formatBytes(e.size), color = TvDim, fontSize = 13.sp)
                    }
                    TvFocusButton("Queue", onClick = {
                        model.enqueueVideo(TvVideoQueueItem.fromLibraryEntry(entry = e, titleOverride = tile.title))
                    })
                    TvFocusButton("Play", primary = true, onClick = { model.playLibraryEntry(e, tile.title) })
                }
            }
        }
    }
}

@Composable
private fun TvAlbumDetailScreen(model: TvModel, tileKey: String) {
    val catalog by model.catalog.collectAsState()
    val musicState by model.musicState.collectAsState()
    val album = catalog.albumByKey(tileKey)
    val primaryActionFocus = remember { FocusRequester() }

    LaunchedEffect(tileKey, album != null) {
        delay(60)
        runCatching { primaryActionFocus.requestFocus() }
    }

    if (album == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            TvFocusButton(
                label = "Back",
                onClick = { model.navigateBack() },
                modifier = Modifier.focusRequester(primaryActionFocus),
            )
        }
        return
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        contentPadding = PaddingValues(bottom = 24.dp),
    ) {
        item {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(20.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(20.dp))
                    .padding(20.dp),
                horizontalArrangement = Arrangement.spacedBy(20.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TvPosterImage(
                    url = "",
                    fallbackTitle = album.album.ifBlank { album.title },
                    monogram = album.monogramText,
                    seed = album.seed,
                    modifier = Modifier.size(136.dp).clip(RoundedCornerShape(16.dp)),
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    TvBadge("ALBUM", color = TvBrand, background = TvBrandSoft)
                    Text(album.album.ifBlank { album.title }, color = TvInk, fontSize = 26.sp, fontWeight = FontWeight.Bold)
                    if (album.artist.isNotBlank()) {
                        Text(album.artist, color = TvDim, fontSize = 16.sp)
                    }
                    Text(tileFactsLine(album), color = TvDim, fontSize = 13.sp)
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 6.dp)) {
                        TvFocusButton(
                            label = "Play Album",
                            primary = true,
                            modifier = Modifier.focusRequester(primaryActionFocus),
                            onClick = { model.playAlbumTracks(album, 0) },
                        )
                        TvFocusButton("Back", onClick = { model.navigateBack() })
                    }
                }
            }
        }
        itemsIndexed(album.items, key = { idx, it -> "${idx}_${it.entry.key}" }) { idx, item ->
            val e = item.entry
            val isCurrent = musicState.currentTrack?.entry?.key == e.key
            TvFocusableCard(onClick = { model.playAlbumTracks(album, idx) }) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(
                        text = trackNo(e).ifBlank { "${idx + 1}" },
                        color = if (isCurrent) TvAccent else TvDim,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.width(34.dp),
                    )
                    Column(Modifier.weight(1f)) {
                        Text(trackName(e), color = if (isCurrent) TvAccent else TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        val artist = e.music?.artist?.takeIf { it.isNotBlank() } ?: album.artist
                        if (artist.isNotBlank()) {
                            Text(artist, color = TvDim, fontSize = 13.sp)
                        }
                    }
                    Text(formatBytes(e.size), color = TvDim, fontSize = 13.sp)
                    if (isCurrent) {
                        TvBadge(if (musicState.playing) "Playing" else "Paused", color = TvAccent, background = TvAccentSoft)
                    }
                }
            }
        }
    }
}

@Composable
private fun TvMusicMiniBar(
    state: TvMusicPlayerState,
    onTogglePlay: () -> Unit,
    onPrev: () -> Unit,
    onNext: () -> Unit,
    onStop: () -> Unit,
) {
    val track = state.currentTrack ?: return
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(TvCardElevated)
            .border(1.dp, TvLine, RoundedCornerShape(16.dp))
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(track.name, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            val timeStr = if (state.durationMs > 0L) "${clock(state.positionMs)} / ${clock(state.durationMs)}" else clock(state.positionMs)
            Text("${state.artist} · ${state.albumTitle} · $timeStr", color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        TvFocusButton("Prev", onClick = onPrev)
        TvFocusButton(if (state.playing) "Pause" else "Play", primary = true, onClick = onTogglePlay)
        TvFocusButton("Next", onClick = onNext)
        TvFocusButton("Stop", accent = TvDanger, onClick = onStop)
    }
}

@Composable
private fun TvLibraryPosterCard(
    tile: LibraryTile,
    apiUrl: String?,
    failClosed: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val posterUrl = remember(tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolvePosterUrl(null, tile.imdb, apiUrl, failClosed)
    }
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = modifier
            .widthIn(min = 148.dp, max = 210.dp)
            .scale(if (focused) 1.04f else 1f)
            .clip(RoundedCornerShape(16.dp))
            .background(if (focused) TvCardElevated else TvCard)
            .then(if (focused) Modifier.border(2.5.dp, TvBrandRing, RoundedCornerShape(16.dp)) else Modifier)
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .aspectRatio(if (tile.kind == LibraryKind.Album) 1f else 2f / 3f)
                .clip(RoundedCornerShape(12.dp)),
        ) {
            TvPosterImage(
                url = posterUrl,
                fallbackTitle = tile.title,
                monogram = tile.monogramText,
                seed = tile.seed,
                thumbLookupKey = tile.imdb ?: tile.key,
                modifier = Modifier.fillMaxSize(),
            )
            if (tile.allSaved) {
                TvBadge(
                    text = "Saved",
                    color = TvAccent,
                    background = TvAccentSoft,
                    modifier = Modifier.align(Alignment.TopEnd).padding(6.dp),
                )
            }
        }
        Text(tile.title, color = TvInk, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(tileFactsLine(tile), color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun TvCatalogPosterCard(
    item: CatalogBrowseItem,
    apiUrl: String?,
    failClosed: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val posterUrl = remember(item.poster, item.imdbId, apiUrl, failClosed) {
        TvImageCache.resolvePosterUrl(item.poster, item.imdbId, apiUrl, failClosed)
    }
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = modifier
            .widthIn(min = 148.dp, max = 210.dp)
            .scale(if (focused) 1.04f else 1f)
            .clip(RoundedCornerShape(16.dp))
            .background(if (focused) TvCardElevated else TvCard)
            .then(if (focused) Modifier.border(2.5.dp, TvBrandRing, RoundedCornerShape(16.dp)) else Modifier)
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .aspectRatio(2f / 3f)
                .clip(RoundedCornerShape(12.dp)),
        ) {
            TvPosterImage(
                url = posterUrl,
                fallbackTitle = item.title,
                monogram = item.title.take(2).uppercase(),
                seed = item.imdbId.hashCode().toLong(),
                thumbLookupKey = item.imdbId,
                modifier = Modifier.fillMaxSize(),
            )
            if (item.savedLocally) {
                TvBadge("Saved", color = TvAccent, background = TvAccentSoft, modifier = Modifier.align(Alignment.TopEnd).padding(6.dp))
            } else if (item.inLibrary) {
                TvBadge("Library", color = TvInfo, background = TvInfoSoft, modifier = Modifier.align(Alignment.TopEnd).padding(6.dp))
            }
        }
        Text(item.title, color = TvInk, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        val sub = listOfNotNull(
            item.year?.toString(),
            item.rating.takeIf { it.isNotBlank() }?.let { "★ $it" },
        ).joinToString(" · ").ifBlank { if (item.isSeries) "Series" else "Movie" }
        Text(sub, color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun TvResumeCard(
    item: VideoResumeInfo,
    apiUrl: String?,
    failClosed: Boolean,
    onClick: () -> Unit,
) {
    val posterUrl = remember(item.tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolvePosterUrl(null, item.tile.imdb, apiUrl, failClosed)
    }
    TvFocusableCard(onClick = onClick, modifier = Modifier.width(290.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            TvPosterImage(
                url = posterUrl,
                fallbackTitle = item.tile.title,
                monogram = item.tile.monogramText,
                seed = item.tile.seed,
                thumbLookupKey = item.tile.imdb ?: item.entry.key,
                modifier = Modifier.width(72.dp).aspectRatio(2f / 3f).clip(RoundedCornerShape(10.dp)),
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(item.tile.title, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (item.entry.isEpisode) {
                    Text(item.entry.episodeLabel, color = TvAccent, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
                Text(
                    "${clock(item.progress.positionMs)} / ${if (item.progress.durationMs > 0L) clock(item.progress.durationMs) else "--:--"}",
                    color = TvDim,
                    fontSize = 12.sp,
                )
                Box(Modifier.fillMaxWidth().height(5.dp).clip(CircleShape).background(TvSurface)) {
                    Box(Modifier.fillMaxWidth(item.fraction.coerceIn(0.02f, 1f)).fillMaxHeight().background(TvAccent))
                }
            }
        }
    }
}

@Composable
fun TvCastQrOverlay(model: TvModel, onDismiss: () -> Unit) {
    val info by model.worker.info.collectAsState()
    val workerErr by model.worker.error.collectAsState()
    val status by model.status.collectAsState()

    TvModalOverlay(
        title = info?.name ?: "PearTube TV",
        subtitle = "Cast Receiver is active in the background. Scan or pick this TV from PearTube on your phone or Mac.",
        onDismiss = onDismiss,
        maxWidth = 780.dp,
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(28.dp),
        ) {
            Box(Modifier.size(210.dp), contentAlignment = Alignment.Center) {
                val uri = info?.pairingUri.orEmpty()
                if (uri.isNotEmpty()) QrCodeView(uri, Modifier.fillMaxSize())
                else CircularProgressIndicator(color = TvAccent)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                TvBadge("READY TO CAST", color = TvAccent, background = TvAccentSoft)
                if (!info?.pairCode.isNullOrBlank()) {
                    Text("Pair Code: ${info?.pairCode}", color = TvInk, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                }
                val peers = status?.peers ?: info?.p2pPeers ?: 0L
                Text("Connected P2P peers: $peers", color = TvDim, fontSize = 14.sp)
                val free = info?.storageFreeBytes ?: 0L
                if (free > 0L) {
                    val label = if (info?.externalStorage == true) "${formatBytes(free)} external seed drive ready"
                    else "${formatBytes(free)} internal seed storage"
                    Text(label, color = if (info?.externalStorage == true) TvAccent else TvDim, fontSize = 13.sp)
                }
                workerErr?.let { err ->
                    Text(err, color = TvDanger, fontSize = 13.sp)
                }
            }
        }
    }
}

@Composable
fun TvVideoQueueOverlay(model: TvModel, onDismiss: () -> Unit) {
    val queue by model.videoQueue.collectAsState()
    val modeTitle = if (queue.shuffleMode) "Shuffle Queue" else "Up Next"
    val headerTitle = if (queue.sourceLabel.isNotBlank()) "${queue.sourceLabel} · $modeTitle" else modeTitle
    val subtitle = if (queue.items.isEmpty()) {
        "Queue episodes or movies from any detail page."
    } else {
        "${plural(queue.remainingCount, "video", "videos")} upcoming"
    }

    TvModalOverlay(
        title = headerTitle,
        subtitle = subtitle,
        onDismiss = onDismiss,
        maxWidth = 820.dp,
        headerAction = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!queue.isActive && queue.items.isNotEmpty()) {
                    TvFocusButton(
                        label = "Play Queue",
                        primary = true,
                        onClick = {
                            onDismiss()
                            model.jumpVideoQueue(0)
                        },
                    )
                }
                if (queue.remainingCount >= 2) {
                    TvFocusButton(
                        label = "Shuffle Upcoming",
                        accent = TvAccent,
                        onClick = model::shuffleUpcomingVideoQueue,
                    )
                }
                if (queue.remainingCount >= 1) {
                    TvFocusButton(
                        label = "Clear",
                        accent = TvDanger,
                        onClick = model::clearUpcomingVideoQueue,
                    )
                }
            }
        },
    ) {
        if (queue.items.isEmpty()) {
            Box(Modifier.fillMaxWidth().padding(vertical = 28.dp), contentAlignment = Alignment.Center) {
                Text("Your Up Next queue is empty.", color = TvDim, fontSize = 15.sp)
            }
        } else {
            val startIdx = if (queue.isActive) queue.currentIndex else 0
            val visibleRows = queue.items.mapIndexed { idx, item -> idx to item }.drop(startIdx)
            LazyColumn(
                modifier = Modifier.weight(1f, fill = false),
                verticalArrangement = Arrangement.spacedBy(10.dp),
                contentPadding = PaddingValues(vertical = 4.dp),
            ) {
                items(visibleRows, key = { (_, item) -> item.queueItemId }) { (idx, item) ->
                    val isNow = queue.isActive && idx == queue.currentIndex
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(if (isNow) TvBrandSoft else TvSurface)
                            .border(1.dp, if (isNow) TvBrand else TvLine, RoundedCornerShape(14.dp))
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                if (isNow) {
                                    TvBadge("NOW PLAYING", color = TvAccent, background = TvAccentSoft)
                                }
                                Text(
                                    text = item.title,
                                    color = TvInk,
                                    fontSize = 15.sp,
                                    fontWeight = if (isNow) FontWeight.Bold else FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            val sub = if (isNow) {
                                item.subtitle.ifBlank { "Now playing" }
                            } else {
                                item.subtitle.ifBlank {
                                    if (item.kind == TvVideoQueueItemKind.Local) "Library" else "External / PearTube"
                                }
                            }
                            Text(sub, color = TvDim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        if (!isNow) {
                            TvFocusButton(
                                label = "Play",
                                primary = true,
                                onClick = {
                                    onDismiss()
                                    model.jumpVideoQueue(idx)
                                },
                            )
                            TvFocusButton(
                                label = "Remove",
                                accent = TvDanger,
                                onClick = { model.removeVideoQueueItem(idx) },
                            )
                        }
                    }
                }
            }
        }
    }
}
