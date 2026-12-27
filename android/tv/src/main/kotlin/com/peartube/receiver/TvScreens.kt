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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.focusGroup
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogEpisode
import com.peartube.app.ERROR_BANNER_AUTO_DISMISS_MS
import com.peartube.app.Entry
import com.peartube.app.LibraryKind
import com.peartube.app.SearchRanking
import com.peartube.app.WatchProgress
import com.peartube.app.WatchSearchHit
import com.peartube.app.LibraryTile
import com.peartube.app.NOTICE_BANNER_AUTO_DISMISS_MS
import com.peartube.app.VideoResumeInfo
import com.peartube.app.findStartedVideos
import com.peartube.app.nextEpisodeForSeries
import com.peartube.app.plural
import com.peartube.app.primaryEntryForVideo
import com.peartube.app.tileFactsLine
import com.peartube.app.trackName
import com.peartube.app.trackNo
import com.peartube.player.tv.LocalVideoNavigationFocus
import com.peartube.player.tv.VideoNavigationFocus
import com.peartube.player.tv.videoReturnCard
import com.peartube.shared.CatalogShelfLogic
import com.peartube.shared.QrCodeView
import com.peartube.shared.clock
import com.peartube.shared.formatBytes
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import java.util.Locale

private val DISCOVER_GENRES = listOf(
    "" to "All",
    "Action" to "Action",
    "Sci-Fi" to "Sci-Fi",
    "Thriller" to "Thriller",
    "Drama" to "Drama",
    "Crime" to "Crime",
    "Mystery" to "Mystery",
    "Comedy" to "Comedy",
    "Horror" to "Horror",
    "Fantasy" to "Fantasy",
    "Adventure" to "Adventure",
    "Biography" to "Biography",
    "History" to "History",
    "Animation" to "Animation",
    "Documentary" to "Documentary",
)

@Composable
private fun InitialContentFocus(delayMs: Long, key: Any? = Unit, secondKey: Any? = Unit, focus: suspend () -> Unit) {
    val navigation = LocalVideoNavigationFocus.current
    LaunchedEffect(key, secondKey) {
        if (navigation == null) delay(delayMs)
        // Late shelf/detail loads must not pull focus back from the launcher or its controls.
        if (navigation?.visitedNavigation != true) focus()
    }
}

@Composable
fun TvRootScreen(
    model: TvModel,
    onExitApp: () -> Unit = {},
    onOpenVideoPlayer: (() -> Unit)? = null,
    onVideoObscured: (Boolean) -> Unit = {},
) {
    val navState by model.navState.collectAsState()
    val firstRunState by model.firstRunState.collectAsState()
    val info by model.worker.info.collectAsState()
    val status by model.status.collectAsState()
    val notice by model.notice.collectAsState()
    val errorBanner by model.errorBanner.collectAsState()
    val videoQueue by model.videoQueue.collectAsState()
    val externalPlayBusy by model.externalPlayBusy.collectAsState()
    val musicState by model.musicState.collectAsState()
    val topLevelNavTick by model.topLevelNavTick.collectAsState()
    val musicExpanded = musicState.isActive && musicState.expanded
    val view = LocalView.current
    val tabFocusRequesters = remember { TvTab.entries.associateWith { FocusRequester() } }
    var quickMenu by remember { mutableStateOf<TvQuickActionMenu?>(null) }
    var tabSelectTick by remember { mutableIntStateOf(0) }
    val activeFirstRunStep = firstRunState.effectiveStep
    val hasAnyModal = quickMenu != null || navState.overlay != TvOverlay.None || musicExpanded
    val videoObscured = activeFirstRunStep != null || hasAnyModal
    val navigation = remember(navState.activeTab, navState.currentRoute) { VideoNavigationFocus() }
    val videoFocus = if (onOpenVideoPlayer != null) navigation else null
    LaunchedEffect(videoObscured) {
        if (videoObscured) navigation.cancelReturn()
        onVideoObscured(videoObscured)
    }

    LaunchedEffect(topLevelNavTick) {
        if (topLevelNavTick > 0L) quickMenu = null
    }

    // Each page keeps its scroll and its focused card while another is open over it, and each tab between visits.
    val pages = rememberSaveableStateHolder()
    val openPages = navState.backStack.mapIndexed { depth, route -> route.pageKey(depth) }
    var lastOpenPages by remember { mutableStateOf(openPages) }
    LaunchedEffect(openPages) {
        (lastOpenPages - openPages.toSet()).forEach(pages::removeState)
        lastOpenPages = openPages
    }

    val contentFocusRequester = remember { FocusRequester() }
    var lastOverlay by remember { mutableStateOf(navState.overlay) }
    var lastQuickMenuOpen by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        if (videoFocus != null) return@LaunchedEffect
        view.requestFocus()
        delay(90)
        val landed = runCatching { contentFocusRequester.requestFocus() }.isSuccess
        if (!landed) {
            runCatching { tabFocusRequesters[navState.activeTab]?.requestFocus() }
        }
    }

    LaunchedEffect(navState.activeTab, tabSelectTick) {
        if (videoFocus != null) return@LaunchedEffect
        if (tabSelectTick > 0 || navState.currentRoute == TvRoute.Main) {
            delay(130)
            val landed = runCatching { contentFocusRequester.requestFocus() }.isSuccess
            if (!landed) {
                delay(120)
                runCatching { contentFocusRequester.requestFocus() }
            }
        }
    }

    LaunchedEffect(
        navState.overlay, navState.currentRoute, quickMenu != null, musicExpanded, activeFirstRunStep,
        videoFocus, if (videoFocus != null) tabSelectTick else 0,
    ) {
        val overlayJustClosed = lastOverlay != TvOverlay.None && navState.overlay == TvOverlay.None
        val quickJustClosed = lastQuickMenuOpen && quickMenu == null
        lastOverlay = navState.overlay
        lastQuickMenuOpen = quickMenu != null
        if (!videoObscured) {
            // Close removes the launcher. Menu keeps it and restores the previous card instead.
            if (videoFocus == null && navigation.returningFromControls) {
                view.requestFocus()
                val tab = if (navState.currentRoute == TvRoute.Main) tabFocusRequesters[navState.activeTab] else null
                navigation.returnAfterClose(tab, contentFocusRequester)
                return@LaunchedEffect
            }
            if (videoFocus == null) delay(80)
            view.requestFocus()
            if (quickJustClosed) {
                runCatching { contentFocusRequester.requestFocus() }
            } else if (videoFocus != null) {
                if (!contentFocusRequester.requestFocus()) videoFocus.launcher.requestFocus()
            } else if (navState.currentRoute == TvRoute.Main && !overlayJustClosed) {
                val landed = runCatching { contentFocusRequester.requestFocus() }.isSuccess
                if (!landed) {
                    runCatching { tabFocusRequesters[navState.activeTab]?.requestFocus() }
                }
            } else {
                runCatching { contentFocusRequester.requestFocus() }
            }
        }
    }

    var topNavFocused by remember(navState.currentRoute) { mutableStateOf(false) }
    LaunchedEffect(notice) {
        val msg = notice ?: return@LaunchedEffect
        if (msg.isNotBlank()) {
            delay(NOTICE_BANNER_AUTO_DISMISS_MS)
            if (model.notice.value == msg) {
                model.clearNotice()
            }
        }
    }
    LaunchedEffect(errorBanner) {
        val err = errorBanner ?: return@LaunchedEffect
        if (err.isNotBlank()) {
            delay(ERROR_BANNER_AUTO_DISMISS_MS)
            if (model.errorBanner.value == err) {
                model.clearErrorBanner()
            }
        }
    }
    if (activeFirstRunStep != null) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(TvBg),
        ) {
            TvFirstRunHost(
                step = activeFirstRunStep,
                model = model,
                onExitApp = onExitApp,
            )
            if (navState.overlay == TvOverlay.VaultUnlock) {
                TvVaultUnlockOverlay(model = model)
            }
        }
        return
    }

    val isMainRoute = navState.currentRoute == TvRoute.Main
    val showVideoAction = videoFocus != null && !videoObscured
    BackHandler(enabled = hasAnyModal || navState.backStack.size > 1 || navState.activeTab != TvTab.Home || !topNavFocused) {
        when {
            musicExpanded -> model.minimizeMusicPlayer()
            quickMenu != null -> quickMenu = null
            navState.overlay != TvOverlay.None || navState.backStack.size > 1 || navState.activeTab != TvTab.Home -> model.navigateBack()
            else -> runCatching { tabFocusRequesters[TvTab.Home]?.requestFocus() }
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(TvBg),
    ) {
        // Detail routes have no reserved app bar. Keep their own headers below the video action.
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(top = if (!isMainRoute && videoFocus != null) 64.dp else 0.dp)
                .focusRequester(contentFocusRequester)
                .focusProperties {
                    onEnter = {
                        if (hasAnyModal) cancelFocusChange()
                        else videoFocus?.cancelReturn()
                    }
                    if (videoFocus != null) onExit = { contentFocusRequester.saveFocusedChild() }
                }
                .focusGroup(),
        ) {
            val isFullBleedScreen = when (navState.currentRoute) {
                TvRoute.Main -> navState.activeTab in setOf(TvTab.Home, TvTab.Library, TvTab.Listen, TvTab.Discover)
                TvRoute.WatchHistory,
                is TvRoute.TitleDetail,
                is TvRoute.LibraryShowDetail,
                is TvRoute.LibraryVideoDetail,
                is TvRoute.AlbumDetail,
                is TvRoute.ShelfBrowse -> true
                else -> false
            }
            val contentModifier = when {
                isFullBleedScreen -> Modifier.fillMaxSize()
                // Search insets its own content, so its rows run to the screen's edges.
                isMainRoute && navState.activeTab == TvTab.Search -> Modifier.fillMaxSize().padding(top = TvNavBottom)
                isMainRoute -> Modifier.fillMaxSize().padding(start = TvPageInset, end = TvPageInset, top = TvNavBottom, bottom = 18.dp)
                else -> Modifier.fillMaxSize().padding(horizontal = TvPageInset, vertical = 18.dp)
            }

            Column(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f).then(contentModifier)) {
                    CompositionLocalProvider(LocalVideoNavigationFocus provides videoFocus) {
                        val page = when {
                            !isMainRoute -> openPages.last()
                            // One page with two tabs: the focus stays on the tab strip when it changes.
                            navState.activeTab == TvTab.Providers -> TvTab.Account.name
                            else -> navState.activeTab.name
                        }
                        pages.SaveableStateProvider(page) {
                            when (val route = navState.currentRoute) {
                                TvRoute.Main -> when (navState.activeTab) {
                                    TvTab.Home -> TvHomeScreen(model = model, onQuickMenu = { quickMenu = it })
                                    TvTab.Library -> TvLibraryScreen(model = model, listen = false, onQuickMenu = { quickMenu = it })
                                    TvTab.Listen -> TvLibraryScreen(model = model, listen = true, onQuickMenu = { quickMenu = it })
                                    TvTab.Discover -> TvDiscoverScreen(model = model, onQuickMenu = { quickMenu = it })
                                    TvTab.Search -> TvSearchScreen(model = model, onQuickMenu = { quickMenu = it })
                                    TvTab.Providers, TvTab.Account -> TvAccountTabs(model, navState.activeTab)
                                }
                                TvRoute.WatchHistory -> TvWatchHistoryScreen(
                                    model = model,
                                    onQuickMenu = { quickMenu = it },
                                )
                                is TvRoute.TitleDetail -> TvTitleDetailScreen(
                                    model = model,
                                    route = route,
                                    onQuickMenu = { quickMenu = it },
                                )
                                is TvRoute.LibraryShowDetail -> TvLibraryShowDetailScreen(
                                    model = model,
                                    tileKey = route.tileKey,
                                    onQuickMenu = { quickMenu = it },
                                )
                                is TvRoute.LibraryVideoDetail -> TvLibraryVideoDetailScreen(
                                    model = model,
                                    tileKey = route.tileKey,
                                )
                                is TvRoute.AlbumDetail -> TvAlbumDetailScreen(model, route.tileKey)
                                is TvRoute.ExternalVideo -> TvExternalVideoDetailScreen(model, route)
                                is TvRoute.CreatorChannel -> TvCreatorChannelScreen(model, route)
                                is TvRoute.ShelfBrowse -> TvShelfBrowseScreen(
                                    model = model,
                                    route = route,
                                    onQuickMenu = { quickMenu = it },
                                )
                            }
                        }
                    }
                }

                TvMusicMiniBarHost(model = model)
            }
        }

        if ((isMainRoute && !musicExpanded) || showVideoAction) {
            TvTopNavBar(
                activeTab = navState.activeTab,
                tabFocusRequesters = tabFocusRequesters,
                castActive = info?.mode != null || musicState.isCastActive,
                peerCount = status?.peers ?: info?.p2pPeers ?: 0L,
                queuedCount = videoQueue.remainingCount,
                onSelectTab = { tab ->
                    model.selectTab(tab)
                    tabSelectTick++
                },
                onOpenQueue = model::openVideoQueueOverlay,
                onOpenCastQr = model::openCastQrOverlay,
                downTarget = contentFocusRequester,
                musicState = musicState,
                onOpenMusicPlayer = model::expandMusicPlayer,
                showLinkTv = firstRunState.accountMode == TvAccountMode.Guest,
                onLinkTv = model::startLinkCandidate,
                showTabs = isMainRoute,
                videoLauncher = videoFocus?.launcher,
                onOpenVideoPlayer = if (showVideoAction && onOpenVideoPlayer != null) {
                    {
                        videoFocus.openControls()
                        onOpenVideoPlayer()
                    }
                } else null,
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .onFocusChanged {
                        topNavFocused = it.hasFocus
                        if (it.hasFocus) videoFocus?.navigationFocused()
                    }
                    .focusProperties {
                        onEnter = {
                            if (hasAnyModal) {
                                cancelFocusChange()
                            } else if (videoFocus?.returningFromControls == true) {
                                if (videoFocus.returnAfterDismiss(contentFocusRequester)) cancelFocusChange()
                            }
                        }
                    }
                    .focusGroup(),
            )
        }

        // Floating notices & stream-resolution feedback above the stage, anchored cleanly at bottom-center
        // so it never overlaps or slips behind the top navigation bar.
        if (errorBanner != null || notice != null || externalPlayBusy) {
            val bottomOffset = if (TvMusicCastLogic.shouldShowBottomMiniBar(musicState)) 96.dp else 28.dp
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .widthIn(max = 560.dp)
                    .padding(start = 44.dp, end = 44.dp, bottom = bottomOffset),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                errorBanner?.let { err ->
                    TvBanner(text = err, isError = true, onDismiss = model::clearErrorBanner)
                }
                notice?.let { msg ->
                    TvBanner(text = msg, isError = false, onDismiss = model::clearNotice)
                }
                if (externalPlayBusy) {
                    Row(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(TvBrandSoft.copy(alpha = 0.94f))
                            .padding(horizontal = 20.dp, vertical = 11.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(color = TvAccent, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                        Text(
                            text = "Finding best stream…",
                            color = TvInk,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }
        }

        if (musicExpanded) {
            TvFullMusicPlayerScreen(
                model = model,
                state = musicState,
            )
        }

        quickMenu?.let { menu ->
            TvQuickActionDialog(
                menu = menu,
                onDismiss = { quickMenu = null },
            )
        }

        when (navState.overlay) {
            TvOverlay.None -> {}
            TvOverlay.CastQr -> TvCastQrOverlay(model = model, onDismiss = model::dismissOverlay)
            TvOverlay.SourcesPicker -> TvSourcesPickerOverlay(model = model)
            TvOverlay.VideoQueue -> TvVideoQueueOverlay(model = model, onDismiss = model::dismissOverlay)
            TvOverlay.PairApprove -> TvPairApproveOverlay(model = model)
            TvOverlay.VaultUnlock -> TvVaultUnlockOverlay(model = model)
        }
    }
}

/** Names an open page for its saved state. A title keeps its page when its art or year arrives later. */
private fun TvRoute.pageKey(depth: Int): String = when (this) {
    is TvRoute.TitleDetail -> "$depth:$type:$imdbId"
    else -> "$depth:$this"
}

/** The account icon's page: the account, and beside it the providers. */
@Composable
private fun TvAccountTabs(model: TvModel, tab: TvTab) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        TvInlineTabStrip(
            items = listOf(TvTab.Account, TvTab.Providers).map { it to it.label },
            selected = tab,
            onSelect = model::selectTab,
            showDivider = false,
        )
        if (tab == TvTab.Providers) TvProvidersScreen(model) else TvAccountScreen(model)
    }
}

private data class TvBackdropTarget(
    val backdropUrl: String,
    val fallbackPosterUrl: String = "",
    val legacyCacheUrls: List<String> = emptyList(),
    val title: String = "",
    val seed: Long = 0L,
)

@Composable
private fun rememberDebouncedBackdrop(
    target: TvBackdropTarget,
    delayMs: Long = 220L,
): TvBackdropTarget {
    var settled by remember { mutableStateOf(target) }
    LaunchedEffect(target) {
        if (settled.backdropUrl == target.backdropUrl && settled.fallbackPosterUrl == target.fallbackPosterUrl) {
            settled = target
        } else if (settled.backdropUrl.isEmpty() && settled.fallbackPosterUrl.isEmpty()) {
            settled = target
        } else {
            delay(delayMs)
            settled = target
        }
    }
    return settled
}

private fun stageForResume(
    item: VideoResumeInfo,
    apiUrl: String?,
    failClosed: Boolean,
    catalogByImdb: Map<String, CatalogBrowseItem>,
): TvStagePreview {
    val matched = item.tile.imdb?.lowercase(Locale.ROOT)?.let { catalogByImdb[it] }
    val durMs = item.progress.durationMs.takeIf { it > 0L }
    val remMs = durMs?.let { (it - item.progress.positionMs).coerceAtLeast(60_000L) }
    val epLabel = item.entry.episodeLabel.takeIf { it.isNotBlank() }
    val sub = buildString {
        if (epLabel != null) append("$epLabel · ")
        append("Resume at ${clock(item.progress.positionMs)}")
    }
    return TvStagePreview(
        key = "resume:${item.entry.key}",
        title = item.tile.title,
        subtitle = sub,
        year = matched?.year ?: item.entry.year?.toIntOrNull(),
        runtimeMs = durMs,
        remainingMs = remMs,
        rating = matched?.rating.orEmpty(),
        genres = matched?.genres.orEmpty(),
        description = matched?.description.orEmpty(),
        backdropUrl = TvImageCache.resolveBackdropUrl(matched?.backdrop, item.tile.imdb, apiUrl, failClosed),
        fallbackPosterUrl = TvImageCache.resolvePosterUrl(matched?.poster, item.tile.imdb, apiUrl, failClosed),
        seed = item.tile.seed,
        badge = if (item.tile.allSaved) "Saved locally" else "",
    )
}

private fun stageForLibraryTile(
    tile: LibraryTile,
    apiUrl: String?,
    failClosed: Boolean,
    catalogByImdb: Map<String, CatalogBrowseItem>,
): TvStagePreview {
    val first = tile.items.firstOrNull()?.entry
    val matched = tile.imdb?.lowercase(Locale.ROOT)?.let { catalogByImdb[it] }
    val sizeBadge = first?.size?.takeIf { it > 0L }?.let(::formatBytes).orEmpty()
    val copyBadge = when {
        tile.kind == LibraryKind.Series -> plural(tile.items.size, "episode", "episodes")
        tile.items.size > 1 -> "${tile.items.size} copies"
        tile.allSaved -> if (sizeBadge.isNotBlank()) "Saved · $sizeBadge" else "Saved locally"
        else -> sizeBadge
    }
    return TvStagePreview(
        key = "lib:${tile.key}",
        title = if (tile.kind == LibraryKind.Album) tile.album.ifBlank { tile.title } else tile.title,
        subtitle = if (tile.kind == LibraryKind.Album) tile.artist else "",
        year = matched?.year ?: first?.year?.toIntOrNull(),
        runtimeMs = matched?.let { TvClockLogic.parseRuntimeMs(it.runtime) },
        rating = matched?.rating.orEmpty(),
        genres = matched?.genres.orEmpty(),
        description = matched?.description.orEmpty(),
        backdropUrl = TvImageCache.resolveBackdropUrl(matched?.backdrop, tile.imdb, apiUrl, failClosed),
        fallbackPosterUrl = TvImageCache.resolvePosterUrl(matched?.poster, tile.imdb, apiUrl, failClosed),
        seed = tile.seed,
        badge = copyBadge,
    )
}

private fun stageForCatalogItem(
    item: CatalogBrowseItem,
    apiUrl: String?,
    failClosed: Boolean,
): TvStagePreview = TvStagePreview(
    key = "cat:${item.imdbId}",
    title = item.title,
    year = item.year,
    runtimeMs = TvClockLogic.parseRuntimeMs(item.runtime),
    rating = item.rating,
    genres = item.genres,
    description = item.description,
    backdropUrl = TvImageCache.resolveBackdropUrl(item.backdrop, item.imdbId, apiUrl, failClosed),
    fallbackPosterUrl = TvImageCache.resolvePosterUrl(item.poster, item.imdbId, apiUrl, failClosed),
    seed = item.imdbId.hashCode().toLong(),
    badge = when {
        item.savedLocally -> "Saved locally"
        item.inLibrary -> "In library"
        else -> ""
    },
)

private fun stageForRecentWatch(
    item: TvRecentWatchItem,
    apiUrl: String?,
    failClosed: Boolean,
): TvStagePreview {
    val (backdrop, fallbackPoster) = TvImageCache.resolveRecentWatchBackdropUrls(item, apiUrl, failClosed)
    val progressLabel = when {
        item.positionMs > 0L && item.durationMs > 0L -> "${clock(item.positionMs)} / ${clock(item.durationMs)}"
        item.positionMs > 0L -> "Watched to ${clock(item.positionMs)}"
        else -> "Recently watched"
    }
    return TvStagePreview(
        key = "recent:${item.id}:${item.watchedAtMs}",
        title = item.title,
        subtitle = listOfNotNull(
            item.subtitle.takeIf { it.isNotBlank() },
            progressLabel,
        ).joinToString(" · "),
        year = item.year,
        runtimeMs = item.durationMs.takeIf { it > 0L },
        remainingMs = item.remainingMs,
        backdropUrl = backdrop,
        fallbackPosterUrl = fallbackPoster,
        legacyCacheUrls = TvImageCache.legacyLoopbackUrlsFor(item),
        seed = item.id.hashCode().toLong(),
    )
}

/** Where Home's rows start: the art and the words about the focused card stand above. */
private val HeroBottom = 200.dp

/** The art and the words of [focused]'s card, or of [resting] until a card has the focus. */
@Composable
private fun TvHomeStage(focused: State<TvStagePreview?>, resting: TvStagePreview) {
    val target = focused.value ?: resting
    var settled by remember { mutableStateOf(target) }
    LaunchedEffect(target) {
        if (settled.key != target.key) delay(200)
        settled = target
    }
    TvFullBleedBackdrop(
        backdropUrl = settled.backdropUrl,
        fallbackPosterUrl = settled.fallbackPosterUrl,
        legacyCacheUrls = settled.legacyCacheUrls,
        fallbackTitle = settled.title,
        seed = settled.seed,
        corner = true,
    )
    Box(
        modifier = Modifier.height(HeroBottom).padding(start = TvPageInset, end = TvPageInset, bottom = 10.dp),
        contentAlignment = Alignment.BottomStart,
    ) {
        TvHero(settled)
    }
}

private fun libraryQuickActionMenu(tile: LibraryTile, model: TvModel, watchHistory: Map<String, WatchProgress>): TvQuickActionMenu {
    if (tile.kind == LibraryKind.Album) {
        return TvQuickActionMenu(
            title = tile.album.ifBlank { tile.title },
            subtitle = tile.artist,
            actions = listOf(
                TvQuickAction("Play Album", primary = true) { model.playAlbumTracks(tile, 0) },
                TvQuickAction("Open Album") { model.openLibraryTile(tile) },
            ),
        )
    }
    val primary = primaryEntryForVideo(tile, watchHistory)
    return TvQuickActionMenu(
        title = tile.title,
        subtitle = tileFactsLine(tile),
        actions = buildList {
            if (primary != null) {
                add(
                    TvQuickAction("Play Now", primary = true) {
                        if (tile.kind == LibraryKind.Series) {
                            model.startLibrarySeriesQueue(tile, startEntry = primary, shuffle = false)
                        } else {
                            model.playLibraryEntry(primary, tile.title)
                        }
                    },
                )
            }
            add(TvQuickAction("Open Details") { model.openLibraryTile(tile) })
            if (primary != null) {
                add(
                    TvQuickAction("Add to Up Next") {
                        model.enqueueVideo(TvVideoQueueItem.fromLibraryEntry(primary, tile.title))
                    },
                )
            }
        },
    )
}

private const val HINT_RESUME = "OK to resume  ·  Hold OK for options"
private const val HINT_OPEN = "OK to open  ·  Hold OK for options"

/** The key of the card at the end of a row that opens all of it. */
private const val SEE_ALL = "see_all"

/** A shelf of catalog titles that loads more near its end and ends in "See all". */
@Composable
private fun TvCatalogShelfRow(
    shelf: TvCatalogShelf,
    model: TvModel,
    focus: TvBrowseFocus,
    apiUrl: String?,
    failClosed: Boolean,
    cardWidth: Dp,
    showLabels: Boolean,
    onFocused: (CatalogBrowseItem) -> Unit,
    onNearEnd: () -> Unit,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val openSeeAll = {
        model.openShelfBrowse(
            shelfId = shelf.id,
            title = shelf.title,
            type = shelf.type,
            list = shelf.list,
            genre = shelf.genre,
            seedItems = shelf.items,
        )
    }
    val keys = remember(shelf.items) { tvCardKeys(shelf.items, CatalogShelfLogic::normalizedKey) + SEE_ALL }
    TvShelf(shelf.id, shelf.title, focus, HINT_OPEN) {
        TvPosterRow(keys = keys, modifier = focus.row(shelf.id), cardWidth = cardWidth) { idx, slot ->
            val item = shelf.items.getOrNull(idx)
            if (item == null) {
                TvSeeAllCard(slot = slot, label = "See all", detail = shelf.title, width = cardWidth, onClick = openSeeAll)
                return@TvPosterRow
            }
            val openDetail = { model.openCatalogItem(item) }
            TvCatalogCard(
                slot = slot,
                item = item,
                apiUrl = apiUrl,
                failClosed = failClosed,
                width = cardWidth,
                showLabels = showLabels,
                onFocused = {
                    onFocused(item)
                    if (idx >= shelf.items.size - 4) onNearEnd()
                },
                onClick = openDetail,
                onLongClick = {
                    onQuickMenu(
                        catalogQuickActionMenu(
                            item = item,
                            model = model,
                            openDetail = openDetail,
                            seeAllLabel = "See All · ${shelf.title}",
                            onSeeAll = openSeeAll,
                        ),
                    )
                },
            )
        }
    }
}

private fun TvModel.openCatalogItem(item: CatalogBrowseItem) = openTitleDetail(
    imdbId = item.imdbId,
    type = item.type,
    fallbackTitle = item.title,
    year = item.year,
    posterUrl = item.poster,
    backdropUrl = item.backdrop,
)

@Composable
private fun TvHomeScreen(
    model: TvModel,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val catalog by model.catalog.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val recentlyWatchedAll by model.recentlyWatched.collectAsState()
    val discoverMovies by model.discoverItems.collectAsState()
    val discoverSeries by model.discoverTrendingSeries.collectAsState()
    val homeShelvesState by model.homeShelves.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata

    LaunchedEffect(apiUrl) {
        if (!apiUrl.isNullOrBlank()) {
            model.refreshHomeShelves(force = false)
        }
    }

    val resumeItems = remember(catalog, watchHistory) {
        findStartedVideos(catalog.videos, watchHistory)
    }
    val recentWatchItems = remember(recentlyWatchedAll, resumeItems) {
        val resumeKeys = resumeItems.map { "lib:${it.entry.key}" }.toSet()
        recentlyWatchedAll.filterNot { it.id in resumeKeys }
    }
    val libraryVideos = remember(catalog) { catalog.videos }
    val musicAlbums = remember(catalog) { catalog.albums }
    val effectiveHomeShelves = remember(homeShelvesState, discoverMovies, discoverSeries) {
        if (homeShelvesState.isNotEmpty()) {
            homeShelvesState.filter { it.items.isNotEmpty() }
        } else {
            val fallback = buildList {
                if (discoverMovies.isNotEmpty()) {
                    add(TvCatalogShelf("home_trending_movies", "Trending Movies", type = "movie", list = "top", items = discoverMovies))
                }
                if (discoverSeries.isNotEmpty()) {
                    add(TvCatalogShelf("home_trending_series", "Trending TV Shows", type = "series", list = "top", items = discoverSeries))
                }
            }
            TvShelfLogic.deduplicateShelves(fallback)
        }
    }
    val catalogByImdb = remember(effectiveHomeShelves, discoverMovies, discoverSeries) {
        (effectiveHomeShelves.flatMap { it.items } + discoverMovies + discoverSeries)
            .associateBy { it.imdbId.lowercase(Locale.ROOT) }
    }

    val hasAnyShelf = resumeItems.isNotEmpty() || recentWatchItems.isNotEmpty() || libraryVideos.isNotEmpty() ||
        effectiveHomeShelves.isNotEmpty() || musicAlbums.isNotEmpty()
    val firstShelfKey = remember(resumeItems.size, recentWatchItems.size, libraryVideos.size, effectiveHomeShelves.firstOrNull()?.id, musicAlbums.size) {
        when {
            resumeItems.isNotEmpty() -> "resume"
            recentWatchItems.isNotEmpty() -> "recent"
            libraryVideos.isNotEmpty() -> "library"
            musicAlbums.isNotEmpty() -> "music"
            effectiveHomeShelves.isNotEmpty() -> effectiveHomeShelves.first().id
            else -> ""
        }
    }

    val focus = rememberTvBrowseFocus()
    var landed by remember { mutableStateOf(false) }
    InitialContentFocus(160, hasAnyShelf) {
        if (hasAnyShelf && !landed) landed = focus.landWhenShown(firstShelfKey)
    }

    val defaultStage = remember(firstShelfKey, resumeItems, recentWatchItems, libraryVideos, effectiveHomeShelves, musicAlbums, catalogByImdb, apiUrl, failClosed) {
        when (firstShelfKey) {
            "resume" -> resumeItems.firstOrNull()?.let { stageForResume(it, apiUrl, failClosed, catalogByImdb) }
            "recent" -> recentWatchItems.firstOrNull()?.let { stageForRecentWatch(it, apiUrl, failClosed) }
            "library" -> libraryVideos.firstOrNull()?.let { stageForLibraryTile(it, apiUrl, failClosed, catalogByImdb) }
            "music" -> musicAlbums.firstOrNull()?.let { stageForLibraryTile(it, apiUrl, failClosed, catalogByImdb) }
            else -> effectiveHomeShelves.firstOrNull()?.items?.firstOrNull()?.let { stageForCatalogItem(it, apiUrl, failClosed) }
        } ?: TvStagePreview(
            key = "welcome",
            title = "Welcome to PearTube",
            description = "Open Discover, link your account, or cast from a device on this Wi-Fi.",
            seed = 7L,
        )
    }

    val starting = !hasAnyShelf && apiUrl.isNullOrBlank()
    val browseFocus = remember { FocusRequester() }
    val panelFocus = focusWhenGone(starting, browseFocus)

    // Read in [TvHomeStage] only, so a focus move does not compose the rows again.
    val focusedStage = remember { mutableStateOf<TvStagePreview?>(null) }
    LaunchedEffect(recentWatchItems) {
        val shown = focusedStage.value?.key ?: return@LaunchedEffect
        if (shown.startsWith("recent:") && recentWatchItems.none { "recent:${it.id}:${it.watchedAtMs}" == shown }) {
            focusedStage.value = null
        }
    }

    Box(Modifier.fillMaxSize().then(focus.screen(firstShelfKey))) {
        TvHomeStage(focusedStage, defaultStage)
        if (starting) {
            TvStartupPanel(model, Modifier.padding(start = TvPageInset, end = TvPageInset, top = HeroBottom + 8.dp).then(panelFocus))
            return@Box
        }
        if (!hasAnyShelf) {
            Row(
                modifier = Modifier.padding(start = TvPageInset, top = HeroBottom + 8.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TvFocusButton(
                    "Browse Discover",
                    modifier = Modifier.focusRequester(browseFocus),
                    primary = true,
                    onClick = { model.selectTab(TvTab.Discover) },
                )
                TvFocusButton("Account & Pairing", onClick = { model.selectTab(TvTab.Account) })
            }
            return@Box
        }
        TvShelfColumn(Modifier.fillMaxSize().padding(top = HeroBottom)) {
            if (resumeItems.isNotEmpty()) {
                item(key = "resume") {
                    TvShelf("resume", "Continue watching", focus, HINT_RESUME) {
                        TvPosterRow(
                            keys = remember(resumeItems) { resumeItems.map { it.entry.key } },
                            modifier = focus.row("resume"),
                            cardWidth = TvHomePosterWidth,
                        ) { idx, slot ->
                            val item = resumeItems[idx]
                            val resume = {
                                if (item.tile.kind == LibraryKind.Series) {
                                    model.startLibrarySeriesQueue(item.tile, startEntry = item.entry, shuffle = false)
                                } else {
                                    model.playLibraryEntry(item.entry, item.tile.title)
                                }
                            }
                            TvContinueCard(
                                slot = slot,
                                item = item,
                                apiUrl = apiUrl,
                                failClosed = failClosed,
                                width = TvHomePosterWidth,
                                onFocused = { focusedStage.value = stageForResume(item, apiUrl, failClosed, catalogByImdb) },
                                onClick = { resume() },
                                onLongClick = {
                                    onQuickMenu(
                                        TvQuickActionMenu(
                                            title = item.tile.title,
                                            subtitle = "Resume at ${clock(item.progress.positionMs)}",
                                            actions = listOf(
                                                TvQuickAction("Resume", primary = true) { resume() },
                                                TvQuickAction("Open Details") { model.openLibraryTile(item.tile) },
                                                TvQuickAction("Add to Up Next") {
                                                    model.enqueueVideo(TvVideoQueueItem.fromLibraryEntry(item.entry, item.tile.title))
                                                },
                                            ),
                                        ),
                                    )
                                },
                            )
                        }
                    }
                }
            }

            if (recentWatchItems.isNotEmpty()) {
                item(key = "recent") {
                    val recent = remember(recentWatchItems) { recentWatchItems.take(16) }
                    val videoWidth = tvWideWidth(TvHomePosterWidth)
                    TvShelf("recent", "Recently watched", focus, HINT_RESUME) {
                        TvPosterRow(
                            keys = remember(recent) { recent.map { it.id } + SEE_ALL },
                            modifier = focus.row("recent"),
                            cardWidth = TvHomePosterWidth,
                            cardWidthOf = { if (it < recent.size && !tvHasPoster(recent[it])) videoWidth else TvHomePosterWidth },
                        ) { idx, slot ->
                            val item = recent.getOrNull(idx)
                            if (item == null) {
                                TvSeeAllCard(
                                    slot = slot,
                                    label = "See full history",
                                    detail = "${recentlyWatchedAll.size} watched",
                                    width = TvHomePosterWidth,
                                    onClick = model::openWatchHistory,
                                )
                                return@TvPosterRow
                            }
                            TvRecentCard(
                                slot = slot,
                                item = item,
                                apiUrl = apiUrl,
                                failClosed = failClosed,
                                width = if (tvHasPoster(item)) TvHomePosterWidth else videoWidth,
                                subtitle = listOfNotNull(
                                    item.year?.toString(),
                                    item.remainingMs?.let { "${TvClockLogic.formatDurationShort(it)} left" },
                                ).joinToString(" · "),
                                showLabels = false,
                                onFocused = { focusedStage.value = stageForRecentWatch(item, apiUrl, failClosed) },
                                onClick = { model.openRecentWatch(item) },
                                onLongClick = {
                                    onQuickMenu(
                                        TvQuickActionMenu(
                                            title = item.title,
                                            subtitle = item.subtitle.ifBlank { "Recently watched" },
                                            actions = listOf(
                                                TvQuickAction("Resume", primary = true) { model.openRecentWatch(item) },
                                                TvQuickAction("Open Details") { model.openRecentWatchDetails(item) },
                                                TvQuickAction("View Full Watch History") { model.openWatchHistory() },
                                                TvQuickAction("Remove from Recently Watched") { model.removeRecentWatch(item.id) },
                                            ),
                                        ),
                                    )
                                },
                            )
                        }
                    }
                }
            }

            if (libraryVideos.isNotEmpty()) {
                item(key = "library") {
                    val tiles = remember(libraryVideos) { libraryVideos.take(24) }
                    TvShelf("library", "From your library", focus, HINT_OPEN) {
                        TvPosterRow(
                            keys = remember(tiles) { tiles.map { it.key } },
                            modifier = focus.row("library"),
                            cardWidth = TvHomePosterWidth,
                        ) { idx, slot ->
                            val tile = tiles[idx]
                            TvLibraryCard(
                                slot = slot,
                                tile = tile,
                                apiUrl = apiUrl,
                                failClosed = failClosed,
                                width = TvHomePosterWidth,
                                showLabels = false,
                                onFocused = { focusedStage.value = stageForLibraryTile(tile, apiUrl, failClosed, catalogByImdb) },
                                onClick = { model.openLibraryTile(tile) },
                                onLongClick = { onQuickMenu(libraryQuickActionMenu(tile, model, watchHistory)) },
                            )
                        }
                    }
                }
            }

            if (musicAlbums.isNotEmpty()) {
                item(key = "music") {
                    val albums = remember(musicAlbums) { musicAlbums.take(24) }
                    val sleeve = tvPosterHeight(TvHomePosterWidth)
                    TvShelf("music", "Your music", focus, HINT_OPEN) {
                        TvPosterRow(
                            keys = remember(albums) { albums.map { it.key } },
                            modifier = focus.row("music"),
                            cardWidth = sleeve,
                        ) { idx, slot ->
                            val album = albums[idx]
                            TvAlbumCard(
                                slot = slot,
                                album = album,
                                width = sleeve,
                                onFocused = { focusedStage.value = stageForLibraryTile(album, apiUrl, failClosed, catalogByImdb) },
                                onClick = { model.openLibraryTile(album) },
                                onLongClick = { onQuickMenu(libraryQuickActionMenu(album, model, watchHistory)) },
                            )
                        }
                    }
                }
            }

            items(effectiveHomeShelves, key = { it.id }) { shelf ->
                TvCatalogShelfRow(
                    shelf = shelf,
                    model = model,
                    focus = focus,
                    apiUrl = apiUrl,
                    failClosed = failClosed,
                    cardWidth = TvHomePosterWidth,
                    showLabels = false,
                    onFocused = { focusedStage.value = stageForCatalogItem(it, apiUrl, failClosed) },
                    onNearEnd = { model.loadMoreHomeShelf(shelf.id) },
                    onQuickMenu = onQuickMenu,
                )
            }
        }
    }
}

/**
 * For a button that leaves the screen when [button] changes. If it had the focus, the focus goes to [target], not
 * nowhere.
 */
@Composable
private fun focusWhenGone(button: Any?, target: FocusRequester): Modifier {
    // Not Compose state: read in the composition where [button] changes, before the button leaves and its focus clears.
    val holder = remember { booleanArrayOf(false) }
    val hadFocus = remember(button) { holder[0] }
    LaunchedEffect(button) {
        if (hadFocus) runCatching { target.requestFocus() }
    }
    return Modifier.onFocusChanged { holder[0] = it.hasFocus }
}

/** The art of the focused title behind a browse screen, a moment after the focus rests. */
@Composable
private fun TvBrowseArt(target: () -> TvBackdropTarget) {
    val settled = rememberDebouncedBackdrop(target())
    TvFullBleedBackdrop(
        backdropUrl = settled.backdropUrl,
        fallbackPosterUrl = settled.fallbackPosterUrl,
        legacyCacheUrls = settled.legacyCacheUrls,
        fallbackTitle = settled.title,
        seed = settled.seed,
        corner = true,
    )
}

private fun catalogBackdrop(item: CatalogBrowseItem?, title: String, apiUrl: String?, failClosed: Boolean) =
    if (item == null) {
        TvBackdropTarget(backdropUrl = "", title = title, seed = title.hashCode().toLong())
    } else {
        TvBackdropTarget(
            backdropUrl = TvImageCache.resolveBackdropUrl(item.backdrop, item.imdbId, apiUrl, failClosed),
            fallbackPosterUrl = TvImageCache.resolvePosterUrl(item.poster, item.imdbId, apiUrl, failClosed),
            title = item.title,
            seed = item.imdbId.hashCode().toLong(),
        )
    }

private fun recentWatchBackdrop(item: TvRecentWatchItem?, apiUrl: String?, failClosed: Boolean): TvBackdropTarget {
    if (item == null) return TvBackdropTarget(backdropUrl = "", title = "Watch History", seed = 19L)
    val (backdrop, fallback) = TvImageCache.resolveRecentWatchBackdropUrls(item, apiUrl, failClosed)
    return TvBackdropTarget(
        backdropUrl = backdrop,
        fallbackPosterUrl = fallback,
        legacyCacheUrls = TvImageCache.legacyLoopbackUrlsFor(item),
        title = item.title,
        seed = item.id.hashCode().toLong(),
    )
}

/** The focused title's name and facts above its grid, and its place among [count] titles. */
@Composable
private fun TvFocusLine(title: String, facts: String, index: Int = 0, count: Int = 0) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = TvPageInset),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = title,
            color = TvWhite,
            fontSize = 18.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        if (facts.isNotBlank()) {
            Text(
                text = facts,
                color = TvInk.copy(alpha = 0.88f),
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (count > 0) {
            Spacer(Modifier.weight(1f))
            TvPositionCounter(currentIndex = index, totalCount = count)
        }
    }
}

/** [TvFocusLine] for a catalog title. Reads the focus here, so a focus move does not compose the screen again. */
@Composable
private fun TvCatalogFocusLine(item: () -> CatalogBrowseItem?, index: () -> Int = { 0 }, count: Int = 0) {
    val shown = item() ?: return
    val runtimeMs = TvClockLogic.parseRuntimeMs(shown.runtime)
    val facts = listOfNotNull(
        shown.year?.toString(),
        runtimeMs?.let(TvClockLogic::formatDurationShort) ?: shown.runtime.takeIf { it.isNotBlank() },
        shown.rating.takeIf { it.isNotBlank() }?.let { "★ $it" },
        LocalTvClock.current.endsAtText(runtimeMs),
    ).joinToString(" · ")
    TvFocusLine(shown.title, facts, index(), count)
}

private const val GRID_COLUMNS = 7
private const val ALBUM_COLUMNS = 6

/** The library: movies, shows, clips and the watch history under Watch, or the albums under Listen. */
@Composable
private fun TvLibraryScreen(
    model: TvModel,
    listen: Boolean,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val catalog by model.catalog.collectAsState()
    val libraryLoad by model.libraryLoad.collectAsState()
    val firstRunState by model.firstRunState.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val recentlyWatched by model.recentlyWatched.collectAsState()
    val filter by model.libraryFilter.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata
    val scope = rememberCoroutineScope()

    val showsHistory = !listen && filter == TvLibraryFilter.History
    val tiles = when {
        listen -> catalog.albums
        filter == TvLibraryFilter.Movies -> catalog.movies
        filter == TvLibraryFilter.Shows -> catalog.series
        filter == TvLibraryFilter.Clips -> catalog.clips
        else -> emptyList()
    }
    val columns = if (listen) ALBUM_COLUMNS else GRID_COLUMNS
    val focusedIndex = remember(filter) { mutableIntStateOf(0) }
    val focusedTile = { tiles.getOrNull(focusedIndex.intValue) ?: tiles.firstOrNull() }
    val focusedHistoryItem = remember { mutableStateOf<TvRecentWatchItem?>(null) }

    val filterTabs = remember(catalog, recentlyWatched.size) {
        TvLibraryFilter.entries.map { item ->
            val count = when (item) {
                TvLibraryFilter.Movies -> catalog.movies.size
                TvLibraryFilter.Shows -> catalog.series.size
                TvLibraryFilter.Clips -> catalog.clips.size
                TvLibraryFilter.History -> recentlyWatched.size
            }
            item to "${item.label} ($count)"
        }
    }
    val focus = rememberTvBrowseFocus()
    // The music page has no filters, so it opens on the first album.
    val firstRow = if (listen) "0" else null
    val controlsFocus = remember { FocusRequester() }
    InitialContentFocus(100) {
        if (!focus.landWhenShown(firstRow)) runCatching { controlsFocus.requestFocus() }
    }
    val starting = tiles.isEmpty() && !libraryLoad.unlinked && apiUrl.isNullOrBlank()
    // Try again goes away when the engine answers, and Retry when a list arrives.
    val retryModifier = focusWhenGone(starting to libraryLoad.failed, controlsFocus)

    Box(Modifier.fillMaxSize().then(focus.screen(firstRow))) {
        TvBrowseArt {
            if (showsHistory) {
                recentWatchBackdrop(focusedHistoryItem.value ?: recentlyWatched.firstOrNull(), apiUrl, failClosed)
            } else {
                val tile = focusedTile()
                TvBackdropTarget(
                    backdropUrl = TvImageCache.resolveBackdropUrl(null, tile?.imdb, apiUrl, failClosed),
                    fallbackPosterUrl = TvImageCache.resolvePosterUrl(null, tile?.imdb, apiUrl, failClosed),
                    title = tile?.title.orEmpty(),
                    seed = tile?.seed ?: 3L,
                )
            }
        }

        Column(
            modifier = Modifier.fillMaxSize().padding(top = TvNavBottom),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = TvPageInset).then(focus.controls()),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                if (listen) {
                    Text(
                        text = "Albums (${tiles.size})",
                        color = TvWhite,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                    )
                } else {
                    TvInlineTabStrip(
                        items = filterTabs,
                        selected = filter,
                        onSelect = { model.setLibraryFilter(it) },
                        showDivider = false,
                        firstItemFocusRequester = controlsFocus,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }
                TvCircleActionButton(
                    glyph = TvGlyph.Refresh,
                    label = "Refresh",
                    onClick = model::refreshCore,
                    modifier = if (listen) Modifier.focusRequester(controlsFocus) else Modifier,
                )
                if (tiles.isNotEmpty()) {
                    TvLibraryCounter({ focusedIndex.intValue }, tiles.size)
                }
            }

            if (showsHistory) {
                TvWatchHistoryGridBody(
                    items = recentlyWatched,
                    focus = focus,
                    focused = focusedHistoryItem,
                    apiUrl = apiUrl,
                    failClosed = failClosed,
                    onOpenItem = model::openRecentWatch,
                    onOpenDetails = model::openRecentWatchDetails,
                    onRemoveItem = model::removeRecentWatch,
                    onClearAll = model::clearRecentWatchHistory,
                    onQuickMenu = onQuickMenu,
                    onBrowseDiscover = { model.selectTab(TvTab.Discover) },
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                )
            } else if (starting) {
                TvStartupPanel(model, Modifier.padding(horizontal = TvPageInset).then(retryModifier))
            } else if (tiles.isEmpty()) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .padding(start = TvPageInset, end = TvPageInset, bottom = 18.dp)
                        .tvPanel(RoundedCornerShape(18.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    val view = libraryLoad.view(hasTiles = false)
                    if (view == TvLibraryView.Unlinked) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text("Your library is not available", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                            Text("Linking this TV did not finish. Link it again to show your library.", color = TvDim, fontSize = 15.sp)
                            TvFocusButton("Link this TV", onClick = model::startLinkCandidate, primary = true)
                        }
                    } else if (view == TvLibraryView.Loading) {
                        Text("Loading your library…", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    } else if (view == TvLibraryView.Failed) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text("Your library could not be loaded", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                            Text(
                                if (libraryLoad.refreshing) "Trying again…" else "Check the connection, then try again.",
                                color = TvDim,
                                fontSize = 15.sp,
                            )
                            // The button stays while the retry runs, so the focus stays on it.
                            TvFocusButton("Retry", onClick = model::retryLibrary, modifier = retryModifier, primary = true)
                        }
                    } else if (firstRunState.accountMode.isGuestLike) {
                        TvGuestChannelGate(onLinkTv = model::startLinkCandidate, containerColor = TvSurface)
                    } else {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            val kind = if (listen) "music" else filter.label.lowercase()
                            Text("No $kind in your library yet", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                            Text(
                                if (listen) "Link your PearTube account to play its music here."
                                else "Link your PearTube account or discover & save titles to watch here.",
                                color = TvDim,
                                fontSize = 15.sp,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvFocusButton("Discover", onClick = { model.selectTab(TvTab.Discover) }, primary = true)
                                TvFocusButton("Account", onClick = { model.selectTab(TvTab.Account) })
                            }
                        }
                    }
                }
            } else {
                // A failed refresh keeps the tiles of the last list, and the focus on them.
                if (libraryLoad.failed) {
                    Row(
                        modifier = Modifier.padding(horizontal = TvPageInset).then(focus.controls()),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            if (libraryLoad.refreshing) "Trying again…" else "The library could not be refreshed. These titles are from the last refresh.",
                            color = TvDim,
                            fontSize = 15.sp,
                        )
                        TvFocusButton("Retry", onClick = model::retryLibrary, modifier = retryModifier)
                    }
                }
                key(filter) {
                    val gridState = rememberLazyListState()
                    Row(Modifier.weight(1f).fillMaxWidth().padding(end = 20.dp)) {
                        TvPosterGrid(
                            keys = remember(tiles) { tiles.map { it.key } },
                            focus = focus,
                            modifier = Modifier.weight(1f).fillMaxHeight(),
                            state = gridState,
                            columns = columns,
                            insetEnd = 14.dp,
                        ) { index, slot, width ->
                            val tile = tiles[index]
                            val onFocused = { focusedIndex.intValue = index }
                            val onLongClick = { onQuickMenu(libraryQuickActionMenu(tile, model, watchHistory)) }
                            if (tile.kind == LibraryKind.Album) {
                                TvAlbumCard(
                                    slot = slot,
                                    album = tile,
                                    width = width,
                                    onFocused = onFocused,
                                    onLongClick = onLongClick,
                                    onClick = { model.openLibraryTile(tile) },
                                )
                            } else {
                                TvLibraryCard(
                                    slot = slot,
                                    tile = tile,
                                    apiUrl = apiUrl,
                                    failClosed = failClosed,
                                    width = width,
                                    subtitle = tile.items.firstOrNull()?.entry?.year ?: tileFactsLine(tile),
                                    onFocused = onFocused,
                                    onLongClick = onLongClick,
                                    onClick = { model.openLibraryTile(tile) },
                                )
                            }
                        }
                        TvLibraryScrubber(tiles, focusedTile) { target ->
                            focusedIndex.intValue = target
                            scope.launch { gridState.animateScrollToItem(target / columns) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TvLibraryCounter(index: () -> Int, count: Int) = TvPositionCounter(currentIndex = index(), totalCount = count)

@Composable
private fun TvLibraryScrubber(tiles: List<LibraryTile>, focused: () -> LibraryTile?, onJumpToIndex: (Int) -> Unit) {
    val letter = focused()?.title?.trim()?.firstOrNull()?.uppercaseChar()
    TvAlphabetScrubber(
        availableBuckets = remember(tiles) { TvClockLogic.alphaIndexBuckets(tiles.map { it.title }) },
        activeChar = if (letter != null && letter in 'A'..'Z') letter else '#',
        onJumpToIndex = onJumpToIndex,
    )
}

private val DISCOVER_TYPES = listOf("movie" to "Movies", "series" to "TV Shows", "videos" to "Videos")

@Composable
private fun TvDiscoverScreen(
    model: TvModel,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val discoverType by model.discoverType.collectAsState()
    val discoverList by model.discoverList.collectAsState()
    val discoverGenre by model.discoverGenre.collectAsState()
    val items by model.discoverItems.collectAsState()
    val movieShelves by model.discoverMovieShelves.collectAsState()
    val seriesShelves by model.discoverSeriesShelves.collectAsState()
    val loadingMore by model.discoverLoadingMore.collectAsState()
    val busy by model.discoverBusy.collectAsState()
    val error by model.discoverError.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata

    val showEditorialShelves = discoverType != "videos" && discoverGenre.isEmpty() && discoverList == "top"
    val activeShelves = remember(discoverType, movieShelves, seriesShelves) {
        val raw = if (discoverType == "series") seriesShelves else movieShelves
        raw.filter { it.items.isNotEmpty() }
    }

    LaunchedEffect(discoverType, showEditorialShelves, apiUrl) {
        if (showEditorialShelves && !apiUrl.isNullOrBlank()) {
            model.refreshDiscoverShelves(discoverType, force = false)
        }
    }

    val focusedIndex = remember(discoverType, discoverList, discoverGenre) { mutableIntStateOf(0) }
    val focusedShelfItem = remember(discoverType) { mutableStateOf<CatalogBrowseItem?>(null) }
    val showsShelves = showEditorialShelves && activeShelves.isNotEmpty()
    val focusedItem = {
        if (showsShelves) {
            focusedShelfItem.value ?: activeShelves.first().items.first()
        } else {
            items.getOrNull(focusedIndex.intValue) ?: items.firstOrNull()
        }
    }

    val focus = rememberTvBrowseFocus()
    val initialDiscoverFocus = remember { FocusRequester() }
    InitialContentFocus(100) {
        if (!focus.landWhenShown()) runCatching { initialDiscoverFocus.requestFocus() }
    }
    val panelFocus = focusWhenGone(apiUrl.isNullOrBlank(), initialDiscoverFocus)

    Box(Modifier.fillMaxSize().then(focus.screen())) {
        if (discoverType != "videos") {
            TvBrowseArt { catalogBackdrop(focusedItem(), "", apiUrl, failClosed) }
        }

        Column(
            modifier = Modifier.fillMaxSize().padding(top = TvNavBottom),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = TvPageInset).then(focus.controls()),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TvInlineTabStrip(
                    items = DISCOVER_TYPES,
                    selected = discoverType,
                    onSelect = { model.setDiscoverFilter(type = it) },
                    showDivider = false,
                    firstItemFocusRequester = initialDiscoverFocus,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (discoverType != "videos") {
                    TvMediaChip(
                        label = "Shelves",
                        highlight = discoverList == "top" && discoverGenre.isEmpty(),
                        onClick = { model.setDiscoverFilter(list = "top", genre = "") },
                    )
                    TvMediaChip(
                        label = "Popular Grid",
                        highlight = discoverList == "popular",
                        onClick = { model.setDiscoverFilter(list = "popular") },
                    )
                    TvCircleActionButton(
                        glyph = TvGlyph.Refresh,
                        label = "Reload",
                        onClick = {
                            if (showEditorialShelves) {
                                model.refreshDiscoverShelves(discoverType, force = true)
                            }
                            model.refreshCatalogBrowse()
                        },
                    )
                }
            }

            if (discoverType == "videos") {
                Box(Modifier.weight(1f).fillMaxWidth().padding(start = TvPageInset, end = TvPageInset, bottom = 12.dp)) {
                    val videos by model.discoverVideoItems.collectAsState()
                    if (videos.isEmpty() && apiUrl.isNullOrBlank()) {
                        TvStartupPanel(model, panelFocus)
                    } else {
                        TvDiscoverVideosContent(model)
                    }
                }
                return@Box
            }

            Row(
                Modifier
                    .fillMaxWidth()
                    .then(focus.controls())
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = TvPageInset),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                DISCOVER_GENRES.forEach { (id, label) ->
                    TvMediaChip(
                        label = label,
                        highlight = discoverGenre == id,
                        onClick = { model.setDiscoverFilter(genre = id) },
                    )
                }
            }

            TvCatalogFocusLine(focusedItem, { focusedIndex.intValue }, if (showEditorialShelves) 0 else items.size)

            error?.let { err ->
                Box(Modifier.padding(horizontal = TvPageInset)) {
                    TvBanner(text = err, isError = true)
                }
            }

            if (showsShelves) {
                key(discoverType) {
                    TvShelfColumn(Modifier.weight(1f).fillMaxWidth()) {
                        items(activeShelves, key = { it.id }) { shelf ->
                            TvCatalogShelfRow(
                                shelf = shelf,
                                model = model,
                                focus = focus,
                                apiUrl = apiUrl,
                                failClosed = failClosed,
                                cardWidth = TvPosterWidth,
                                showLabels = true,
                                onFocused = { focusedShelfItem.value = it },
                                onNearEnd = { model.loadMoreDiscoverShelf(discoverType, shelf.id) },
                                onQuickMenu = onQuickMenu,
                            )
                        }
                    }
                }
            } else if (items.isEmpty() && apiUrl.isNullOrBlank()) {
                TvStartupPanel(model, Modifier.padding(horizontal = TvPageInset).then(panelFocus))
            } else if (busy && items.isEmpty()) {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = TvAccent)
                }
            } else if (items.isEmpty()) {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text("No catalog items available", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        Text("Check network settings or search directly in Search.", color = TvDim, fontSize = 14.sp)
                    }
                }
            } else {
                key(discoverType, discoverList, discoverGenre) {
                    TvCatalogGrid(
                        items = items,
                        model = model,
                        focus = focus,
                        apiUrl = apiUrl,
                        failClosed = failClosed,
                        loadingMore = loadingMore,
                        onFocused = { focusedIndex.intValue = it },
                        onNearEnd = model::loadMoreDiscoverGrid,
                        onQuickMenu = onQuickMenu,
                        modifier = Modifier.weight(1f).fillMaxWidth(),
                    )
                }
            }
        }
    }
}

/** Catalog titles that load more when the focus is two rows from the end. */
@Composable
private fun TvCatalogGrid(
    items: List<CatalogBrowseItem>,
    model: TvModel,
    focus: TvBrowseFocus,
    apiUrl: String?,
    failClosed: Boolean,
    loadingMore: Boolean,
    onFocused: (Int) -> Unit,
    onNearEnd: () -> Unit,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
    modifier: Modifier = Modifier,
) {
    TvPosterGrid(
        keys = remember(items) { tvCardKeys(items, CatalogShelfLogic::normalizedKey) },
        focus = focus,
        modifier = modifier,
        columns = GRID_COLUMNS,
        loadingMore = loadingMore,
    ) { index, slot, width ->
        val item = items[index]
        val openDetail = { model.openCatalogItem(item) }
        TvCatalogCard(
            slot = slot,
            item = item,
            apiUrl = apiUrl,
            failClosed = failClosed,
            width = width,
            onFocused = {
                onFocused(index)
                if (index >= items.size - 2 * GRID_COLUMNS) onNearEnd()
            },
            onClick = openDetail,
            onLongClick = { onQuickMenu(catalogQuickActionMenu(item = item, model = model, openDetail = openDetail)) },
        )
    }
}

private fun catalogQuickActionMenu(
    item: CatalogBrowseItem,
    model: TvModel,
    openDetail: () -> Unit,
    seeAllLabel: String? = null,
    onSeeAll: (() -> Unit)? = null,
): TvQuickActionMenu = TvQuickActionMenu(
    title = item.title,
    subtitle = listOfNotNull(
        item.year?.toString(),
        item.runtime.takeIf { it.isNotBlank() },
        item.rating.takeIf { it.isNotBlank() }?.let { "★ $it" },
    ).joinToString(" · "),
    actions = buildList {
        if (!item.isSeries) {
            add(
                TvQuickAction("Play Now", primary = true) {
                    model.playCatalogOrImdb(
                        id = item.id,
                        imdbId = item.imdbId,
                        type = item.type,
                        title = item.title,
                        year = item.year,
                    )
                },
            )
        }
        add(TvQuickAction("Open Details", primary = item.isSeries, onClick = openDetail))
        add(
            TvQuickAction("Choose Source / Version") {
                model.openSourcesPicker(
                    id = item.id,
                    imdbId = item.imdbId,
                    type = item.type,
                    title = item.title,
                    year = item.year,
                )
            },
        )
        if (!item.isSeries) {
            add(
                TvQuickAction("Add to Up Next") {
                    model.enqueueVideo(
                        TvVideoQueueItem.fromCatalogMovie(
                            imdbId = item.imdbId,
                            id = item.id,
                            title = item.title,
                            year = item.year,
                        ),
                    )
                },
            )
        }
        if (!seeAllLabel.isNullOrBlank() && onSeeAll != null) {
            add(TvQuickAction(seeAllLabel, onClick = onSeeAll))
        }
    },
)

/** The title of a page opened over the tabs, with its Back button. */
@Composable
private fun TvPageHeader(title: String, count: String, focus: TvBrowseFocus, onBack: () -> Unit) {
    TvAmbientTopBar(
        sectionLabel = title,
        modifier = Modifier.padding(horizontal = TvPageInset).then(focus.controls()),
        leadingContent = {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                TvCircleActionButton(glyph = TvGlyph.Back, label = "Back", onClick = onBack)
                Text(
                    text = title,
                    color = TvWhite,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (count.isNotEmpty()) {
                    Text(text = count, color = TvDim, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                }
            }
        },
    )
}

/** Every title of a Home or Discover shelf. */
@Composable
private fun TvShelfBrowseScreen(
    model: TvModel,
    route: TvRoute.ShelfBrowse,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val shelfState by model.shelfBrowseState.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata

    val items = shelfState.items
    val focusedIndex = remember { mutableIntStateOf(0) }
    val focusedItem = { items.getOrNull(focusedIndex.intValue) ?: items.firstOrNull() }
    val focus = rememberTvBrowseFocus()
    var landed by remember { mutableStateOf(false) }
    InitialContentFocus(100, items.isNotEmpty()) {
        if (items.isNotEmpty() && !landed) landed = focus.landWhenShown("0")
    }

    Box(Modifier.fillMaxSize().then(focus.screen("0"))) {
        TvBrowseArt { catalogBackdrop(focusedItem(), route.title, apiUrl, failClosed) }

        Column(
            modifier = Modifier.fillMaxSize().padding(top = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            TvPageHeader(
                title = route.title,
                count = if (items.isEmpty()) "" else "${items.size}${if (shelfState.hasMore) "+" else ""} titles",
                focus = focus,
                onBack = { model.navigateBack() },
            )
            TvCatalogFocusLine(focusedItem, { focusedIndex.intValue }, items.size)

            shelfState.error?.let { err ->
                Box(Modifier.padding(horizontal = TvPageInset)) {
                    TvBanner(text = err, isError = true)
                }
            }

            if (shelfState.busy && items.isEmpty()) {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = TvAccent)
                }
            } else {
                TvCatalogGrid(
                    items = items,
                    model = model,
                    focus = focus,
                    apiUrl = apiUrl,
                    failClosed = failClosed,
                    loadingMore = shelfState.loadingMore,
                    onFocused = { focusedIndex.intValue = it },
                    onNearEnd = model::loadMoreShelfBrowse,
                    onQuickMenu = onQuickMenu,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                )
            }
        }
    }
}

@Composable
private fun TvWatchHistoryScreen(
    model: TvModel,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val recentlyWatched by model.recentlyWatched.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata
    val focusedItem = remember { mutableStateOf<TvRecentWatchItem?>(null) }
    val focus = rememberTvBrowseFocus()
    InitialContentFocus(100) { focus.landWhenShown("0") }

    Box(Modifier.fillMaxSize().then(focus.screen("0"))) {
        TvBrowseArt { recentWatchBackdrop(focusedItem.value ?: recentlyWatched.firstOrNull(), apiUrl, failClosed) }

        Column(
            modifier = Modifier.fillMaxSize().padding(top = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            TvPageHeader(
                title = "Watch History",
                count = if (recentlyWatched.isEmpty()) "" else "${recentlyWatched.size} watched",
                focus = focus,
                onBack = { model.navigateBack() },
            )
            TvWatchHistoryGridBody(
                items = recentlyWatched,
                focus = focus,
                focused = focusedItem,
                apiUrl = apiUrl,
                failClosed = failClosed,
                onOpenItem = model::openRecentWatch,
                onOpenDetails = model::openRecentWatchDetails,
                onRemoveItem = model::removeRecentWatch,
                onClearAll = model::clearRecentWatchHistory,
                onQuickMenu = onQuickMenu,
                onBrowseDiscover = { model.selectTab(TvTab.Discover) },
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
        }
    }
}

/** [TvFocusLine] for the [focused] item of the watch history, or its first. */
@Composable
private fun TvHistoryFocusLine(focused: State<TvRecentWatchItem?>, items: List<TvRecentWatchItem>) {
    val clock = LocalTvClock.current
    val index = items.indexOfFirst { it.id == focused.value?.id }.coerceAtLeast(0)
    val item = items.getOrNull(index) ?: return
    val facts = listOfNotNull(
        item.subtitle.takeIf { it.isNotBlank() },
        when {
            item.positionMs > 0L && item.durationMs > 0L -> "${clock(item.positionMs)} / ${clock(item.durationMs)}"
            item.positionMs > 0L -> "Watched to ${clock(item.positionMs)}"
            else -> null
        },
        clock.endsAtText(item.remainingMs),
        TvRecentWatchLogic.formatWatchedAgo(item.watchedAtMs, clock.nowMs).takeIf { it.isNotBlank() },
    ).joinToString(" · ")
    TvFocusLine(item.title, facts, index, items.size)
}

@Composable
private fun TvWatchHistoryGridBody(
    items: List<TvRecentWatchItem>,
    focus: TvBrowseFocus,
    focused: MutableState<TvRecentWatchItem?>,
    apiUrl: String?,
    failClosed: Boolean,
    onOpenItem: (TvRecentWatchItem) -> Unit,
    onOpenDetails: (TvRecentWatchItem) -> Unit,
    onRemoveItem: (String) -> Unit,
    onClearAll: () -> Unit,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
    onBrowseDiscover: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var selectedFilter by rememberSaveable { mutableStateOf(TvWatchHistoryFilter.All) }
    val filtered = remember(items, selectedFilter) { TvRecentWatchLogic.filter(items, selectedFilter) }
    val clock = LocalTvClock.current

    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = TvPageInset).then(focus.controls()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TvWatchHistoryFilter.entries.forEach { f ->
                val count = remember(items, f) { TvRecentWatchLogic.filter(items, f).size }
                TvMediaChip(
                    label = if (count > 0 && f != TvWatchHistoryFilter.All) "${f.label} ($count)" else f.label,
                    highlight = selectedFilter == f,
                    onClick = { selectedFilter = f },
                )
            }
            Spacer(Modifier.weight(1f))
            if (items.isNotEmpty()) {
                TvMediaChip(
                    label = "Clear History",
                    onClick = onClearAll,
                )
            }
        }

        TvHistoryFocusLine(focused, filtered)

        if (filtered.isEmpty()) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .padding(start = TvPageInset, end = TvPageInset, bottom = 18.dp)
                    .tvPanel(RoundedCornerShape(18.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = if (items.isEmpty()) "No watch history yet" else "No ${selectedFilter.label.lowercase(Locale.ROOT)} items in history",
                        color = TvInk,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        text = "Everything you play across movies, shows, and videos is saved here so you can jump right back in.",
                        color = TvDim,
                        fontSize = 14.sp,
                    )
                    if (items.isEmpty()) {
                        TvFocusButton("Browse Discover", primary = true, onClick = onBrowseDiscover)
                    } else {
                        TvFocusButton("Show All History", primary = true, onClick = { selectedFilter = TvWatchHistoryFilter.All })
                    }
                }
            }
        } else {
            key(selectedFilter) {
                TvPosterGrid(
                    keys = remember(filtered) { filtered.map { it.id } },
                    focus = focus,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    columns = GRID_COLUMNS,
                    wide = { !tvHasPoster(filtered[it]) },
                ) { index, slot, width ->
                    val item = filtered[index]
                    val facts = listOfNotNull(
                        item.subtitle.takeIf { it.isNotBlank() },
                        TvRecentWatchLogic.formatWatchedAgo(item.watchedAtMs, clock.nowMs).takeIf { it.isNotBlank() },
                    ).joinToString(" · ")
                    TvRecentCard(
                        slot = slot,
                        item = item,
                        apiUrl = apiUrl,
                        failClosed = failClosed,
                        width = width,
                        subtitle = facts,
                        onFocused = { focused.value = item },
                        onClick = { onOpenItem(item) },
                        onLongClick = {
                            onQuickMenu(
                                TvQuickActionMenu(
                                    title = item.title,
                                    subtitle = facts.ifBlank { "Watch history" },
                                    actions = listOf(
                                        TvQuickAction("Resume", primary = true) { onOpenItem(item) },
                                        TvQuickAction("Open Details") { onOpenDetails(item) },
                                        TvQuickAction("Remove from History") { onRemoveItem(item.id) },
                                        TvQuickAction("Clear All Watch History") { onClearAll() },
                                    ),
                                ),
                            )
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun TvSearchScreen(
    model: TvModel,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val query by model.searchQuery.collectAsState()
    val searchHistory by model.searchHistory.collectAsState()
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
    // Films and shows rank with the catalog by relevance below; this row keeps the other library kinds.
    val otherLibraryTiles = remember(localTiles) {
        localTiles.filterNot { it.kind == LibraryKind.Movie || it.kind == LibraryKind.Series }
    }
    val watchQuery = query.trim()
    val catalogCurrent = catSearch.query.equals(watchQuery, ignoreCase = true)
    val catalogHits = remember(catSearch.movies, catSearch.series) {
        (catSearch.movies + catSearch.series).distinctBy { "${it.type}:${it.imdbId}" }
    }
    val watchHits = remember(catalog, watchQuery, catalogHits, catalogCurrent) {
        if (watchQuery.length < 2) {
            emptyList()
        } else {
            val libraryImdbIds = catalog.videos.mapNotNullTo(HashSet()) { it.imdb?.lowercase(Locale.ROOT) }
            SearchRanking.watchSearchHits(
                watchQuery,
                catalog.movies + catalog.series,
                if (catalogCurrent) SearchRanking.rankCatalogItems(watchQuery, catalogHits, libraryImdbIds) else emptyList(),
            )
        }
    }
    val catalogStatus = if (watchQuery.length < 2 || apiUrl.isNullOrBlank()) {
        null
    } else {
        SearchRanking.catalogSearchStatus(
            query = watchQuery,
            // Until the debounced search starts, the state still holds the previous query.
            busy = catSearch.busy || !catalogCurrent,
            error = catSearch.catalogError.takeIf { catalogCurrent },
            note = catSearch.note.takeIf { catalogCurrent },
            hasCatalogTitles = catalogCurrent && catalogHits.isNotEmpty(),
            hasAnyTitles = watchHits.isNotEmpty(),
        )
    }
    val localTracks = remember(catalog, query) { TvStateLogic.filterLibraryTracks(catalog, query) }
    val directVideoMatch = remember(query) { TvStateLogic.detectDirectExternalVideoUrl(query) }
    val searchBtnFocus = remember { FocusRequester() }
    val keyboardController = LocalSoftwareKeyboardController.current
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle

    DisposableEffect(context, lifecycle, model) {
        val registration = TvSearchVoiceRegistration(context, lifecycle) { transcript ->
            model.submitSearch(transcript)
        }
        registration.start()
        onDispose { registration.stop() }
    }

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
                onClick = {
                    keyboardController?.hide()
                    model.submitSearch(query)
                },
                primary = directVideoMatch == null,
                busy = catSearch.busy || catSearch.externalBusy,
                modifier = Modifier.focusRequester(searchBtnFocus),
            )
            if (query.isNotBlank()) {
                TvFocusButton(
                    label = "Clear",
                    onClick = {
                        keyboardController?.hide()
                        runCatching { searchBtnFocus.requestFocus() }
                        model.updateSearchQuery("")
                    },
                )
            }
        }

        if (apiUrl.isNullOrBlank()) {
            TvBanner(text = "Local engine is starting… search results will appear once ready.", isError = false)
        } else {
            catSearch.error?.takeIf { it.isNotBlank() && it != catSearch.catalogError }?.let { err ->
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

        val trendingNow by model.discoverItems.collectAsState()
        val firstRunState by model.firstRunState.collectAsState()
        val isGuest = firstRunState.accountMode.isGuestLike
        val quickQueries = remember { listOf("Sci-Fi", "Action", "Comedy", "Thriller", "Documentary", "Animation", "4K") }
        val matchingHistory = remember(searchHistory, query) {
            TvSearchHistoryLogic.matchingSuggestions(searchHistory, query, limit = 8)
        }

        if (query.isNotBlank() && matchingHistory.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Recent:", color = TvDim, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                matchingHistory.forEach { entry ->
                    TvMediaChip(
                        label = entry.query,
                        onClick = {
                            keyboardController?.hide()
                            model.updateSearchQuery(entry.query)
                            model.submitSearch(entry.query)
                        },
                        onLongClick = {
                            onQuickMenu(
                                TvQuickActionMenu(
                                    title = entry.query,
                                    subtitle = "Search History",
                                    actions = listOf(
                                        TvQuickAction("Search Again", primary = true) {
                                            keyboardController?.hide()
                                            model.updateSearchQuery(entry.query)
                                            model.submitSearch(entry.query)
                                        },
                                        TvQuickAction("Remove from Search History") {
                                            model.removeSearchHistory(entry.query)
                                        },
                                        TvQuickAction("Clear All Search History") {
                                            model.clearSearchHistory()
                                        },
                                    ),
                                ),
                            )
                        },
                    )
                }
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(20.dp),
            contentPadding = PaddingValues(bottom = 24.dp),
        ) {
            if (query.isBlank() && localTiles.isEmpty()) {
                if (searchHistory.isNotEmpty()) {
                    item(key = "search_recent_history") {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text("Recent Searches", color = TvWhite.copy(alpha = 0.90f), fontSize = 14.sp, fontWeight = FontWeight.Bold)
                                TvMediaChip(
                                    label = "Clear History",
                                    onClick = {
                                        keyboardController?.hide()
                                        runCatching { searchBtnFocus.requestFocus() }
                                        model.clearSearchHistory()
                                    },
                                )
                            }
                            Row(
                                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                searchHistory.take(16).forEach { entry ->
                                    TvMediaChip(
                                        label = entry.query,
                                        highlight = true,
                                        onClick = {
                                            keyboardController?.hide()
                                            model.updateSearchQuery(entry.query)
                                            model.submitSearch(entry.query)
                                        },
                                        onLongClick = {
                                            onQuickMenu(
                                                TvQuickActionMenu(
                                                    title = entry.query,
                                                    subtitle = "Search History",
                                                    actions = listOf(
                                                        TvQuickAction("Search Again", primary = true) {
                                                            keyboardController?.hide()
                                                            model.updateSearchQuery(entry.query)
                                                            model.submitSearch(entry.query)
                                                        },
                                                        TvQuickAction("Remove from Search History") {
                                                            model.removeSearchHistory(entry.query)
                                                        },
                                                        TvQuickAction("Clear All Search History") {
                                                            model.clearSearchHistory()
                                                        },
                                                    ),
                                                ),
                                            )
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
                item {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text("Quick Search", color = TvDim, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            quickQueries.forEach { term ->
                                TvMediaChip(
                                    label = term,
                                    onClick = {
                                        keyboardController?.hide()
                                        model.updateSearchQuery(term)
                                        model.submitSearch(term)
                                    },
                                )
                            }
                        }
                    }
                }
                if (trendingNow.isNotEmpty()) {
                    item {
                        TvSectionHeader("Trending Now")
                        Spacer(Modifier.height(10.dp))
                        LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                            items(trendingNow.take(16), key = { "st_${it.imdbId}" }) { item ->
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
            catalogStatus?.let { status ->
                item(key = "search_catalog_status") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(Modifier.weight(1f)) { TvBanner(text = status.text, isError = status.failed) }
                        if (status.failed) {
                            TvMediaChip(label = "Retry", highlight = true, onClick = { model.submitSearch(watchQuery) })
                        }
                    }
                }
            }
            if (watchHits.isNotEmpty()) {
                item(key = "search_watch_hits") {
                    TvSectionHeader("Movies & TV (${watchHits.size})")
                    Spacer(Modifier.height(10.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        items(watchHits.take(20), key = { hit ->
                            when (hit) {
                                is WatchSearchHit.Library -> "sl_${hit.tile.key}"
                                is WatchSearchHit.Catalog -> "sc_${hit.item.type}_${hit.item.imdbId}"
                            }
                        }) { hit ->
                            when (hit) {
                                is WatchSearchHit.Library -> TvLibraryPosterCard(
                                    tile = hit.tile,
                                    apiUrl = apiUrl,
                                    failClosed = failClosed,
                                    onClick = { model.openLibraryTile(hit.tile) },
                                )
                                is WatchSearchHit.Catalog -> {
                                    val item = hit.item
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

            if (otherLibraryTiles.isNotEmpty()) {
                item {
                    TvSectionHeader("In Your Library (${otherLibraryTiles.size})")
                    Spacer(Modifier.height(10.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        items(otherLibraryTiles.take(15), key = { "sl_${it.key}" }) { tile ->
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
                        if (isGuest) {
                            TvGuestChannelGate(onLinkTv = model::startLinkCandidate)
                        }
                        catSearch.externalCandidates.take(15).forEach { cand ->
                            val localTorrentOnly = cand.kind.equals("magnet", ignoreCase = true) && !cand.cached && tvDebridCount == 0
                            val canSaveRelay = !isGuest && homeRelayConfigured && !localTorrentOnly
                            TvExternalCandidateRow(
                                candidate = cand,
                                resolving = resolvingId == cand.id,
                                saving = savingId == cand.id,
                                homeRelayConfigured = canSaveRelay,
                                onPlay = { model.playExternalCandidate(cand, usePickerTarget = false) },
                                onSaveLocal = if (isGuest) null else {
                                    { model.saveExternalCandidate(cand, target = "local", usePickerTarget = false) }
                                },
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
private fun TvTitleDetailScreen(
    model: TvModel,
    route: TvRoute.TitleDetail,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val detailState by model.titleDetailState.collectAsState()
    val catalog by model.catalog.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val recentlyWatched by model.recentlyWatched.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata

    val routeImdb = remember(route.imdbId) { TvRecentWatchLogic.normalizeImdbId(route.imdbId) }
    val detailMatchesRoute = routeImdb.isNotEmpty() &&
        TvRecentWatchLogic.normalizeImdbId(detailState.imdbId) == routeImdb
    val detail = if (detailMatchesRoute) detailState.detail else null
    val similarItems = if (detailMatchesRoute) detailState.similar else emptyList()
    val detailBusy = if (detailMatchesRoute) detailState.busy else routeImdb.startsWith("tt")
    val detailError = if (detailMatchesRoute) detailState.error else null
    LaunchedEffect(route.imdbId, route.type) {
        if (routeImdb.startsWith("tt") &&
            TvRecentWatchLogic.normalizeImdbId(model.titleDetailState.value.imdbId) != routeImdb
        ) {
            model.loadTitleDetail(routeImdb, route.type)
        }
    }
    val title = detail?.title ?: route.fallbackTitle.ifBlank { "Loading title…" }
    val year = detail?.year ?: route.year
    val type = detail?.type ?: route.type
    val isSeries = type.equals("series", ignoreCase = true)
    val backdropUrl = remember(detail?.backdrop, route.backdropUrl, route.imdbId, apiUrl, failClosed) {
        TvImageCache.resolveBackdropUrl(
            detail?.backdrop?.ifBlank { route.backdropUrl } ?: route.backdropUrl,
            route.imdbId,
            apiUrl,
            failClosed,
        )
    }
    val fallbackPosterUrl = remember(detail?.poster, route.posterUrl, route.imdbId, apiUrl, failClosed) {
        TvImageCache.resolvePosterUrl(
            detail?.poster?.ifBlank { route.posterUrl } ?: route.posterUrl,
            route.imdbId,
            apiUrl,
            failClosed,
        )
    }
    val logoUrl = remember(route.imdbId, apiUrl, failClosed) {
        TvImageCache.resolveLogoUrl(route.imdbId, apiUrl, failClosed)
    }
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
    val recentForTitle = remember(recentlyWatched, route.imdbId) {
        TvRecentWatchLogic.latestWatchedForImdb(recentlyWatched, route.imdbId)
    }
    val (targetSeason, targetEpisode) = remember(route.initialSeason, route.initialEpisode, recentForTitle, resumeLocalEp) {
        TvRecentWatchLogic.resolveResumeEpisode(
            routeSeason = route.initialSeason,
            routeEpisode = route.initialEpisode,
            recent = recentForTitle,
            localSeason = resumeLocalEp?.season,
            localEpisode = resumeLocalEp?.episode,
        )
    }
    val recentSeriesResumeMs = if (isSeries && recentForTitle != null &&
        recentForTitle.season == targetSeason && recentForTitle.episode == targetEpisode
    ) {
        TvRecentWatchLogic.resumePositionMs(recentForTitle)
    } else {
        0L
    }
    val isSeriesResumePartial = (resumeLocalEp != null && watchHistory[resumeLocalEp.key]?.partial == true) ||
        recentSeriesResumeMs > 0L
    val seriesStartIdx = remember(showQueueItems, targetSeason, targetEpisode, resumeLocalEp) {
        if (targetSeason != null && targetEpisode != null) {
            val matched = showQueueItems.indexOfFirst {
                it.season == targetSeason && it.episode == targetEpisode
            }
            if (matched >= 0) return@remember matched
        }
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
        val raw = if (sortedEpisodes.isNotEmpty()) {
            sortedEpisodes.map { it.season }.distinct().sorted()
        } else {
            localTile?.let { TvStateLogic.sortLibraryEpisodes(it).mapNotNull { e -> e.season }.distinct().sorted() }.orEmpty()
        }
        raw.filter { it > 0 } + raw.filter { it == 0 }
    }
    var selectedSeason by remember(route.imdbId, targetSeason, seasons) {
        mutableIntStateOf(
            targetSeason?.takeIf { it in seasons }
                ?: seasons.firstOrNull { it > 0 }
                ?: seasons.firstOrNull()
                ?: 1,
        )
    }
    val seasonEpisodes = remember(sortedEpisodes, selectedSeason) {
        sortedEpisodes.filter { it.season == selectedSeason }
    }
    var focusedEpisode by remember(route.imdbId, selectedSeason) {
        mutableStateOf<CatalogEpisode?>(null)
    }
    val stageEpisode = focusedEpisode
        ?: targetEpisode?.takeIf { targetSeason == null || targetSeason == selectedSeason }
            ?.let { epNum -> seasonEpisodes.firstOrNull { it.episode == epNum } }
        ?: seasonEpisodes.firstOrNull()

    val primaryActionFocus = remember { FocusRequester() }
    val detailListState = rememberLazyListState()
    InitialContentFocus(100, route, detail != null) {
        runCatching { primaryActionFocus.requestFocus() }
        delay(90)
        detailListState.scrollToItem(0)
    }

    val localMovieEntry = if (!isSeries) localTile?.items?.firstOrNull()?.entry else null
    val localMovieProgress = localMovieEntry?.let { watchHistory[it.key] }
    val recentMovieResumeMs = if (!isSeries) TvRecentWatchLogic.resumePositionMs(recentForTitle) else 0L
    val isMovieResumePartial = localMovieProgress?.partial == true || recentMovieResumeMs > 0L
    val runtimeMs = TvClockLogic.parseRuntimeMs(detail?.runtime)
        ?: localMovieProgress?.durationMs?.takeIf { it > 0L }
        ?: recentForTitle?.durationMs?.takeIf { it > 0L }
    val remainingMs = when {
        localMovieProgress != null && localMovieProgress.partial && localMovieProgress.durationMs > 0L ->
            (localMovieProgress.durationMs - localMovieProgress.positionMs).coerceAtLeast(60_000L)
        !isSeries && recentForTitle?.remainingMs != null -> recentForTitle.remainingMs
        else -> runtimeMs
    }

    val startItem = showQueueItems.getOrNull(seriesStartIdx)
    val playSeason = if (isSeries) stageEpisode?.season ?: startItem?.season ?: targetSeason ?: sortedEpisodes.firstOrNull()?.season ?: 1 else null
    val playEpisode = if (isSeries) stageEpisode?.episode ?: startItem?.episode ?: targetEpisode ?: sortedEpisodes.firstOrNull()?.episode ?: 1 else null
    val stageEpResumeMs = if (isSeries && stageEpisode != null &&
        recentForTitle?.season == stageEpisode.season && recentForTitle.episode == stageEpisode.episode
    ) {
        TvRecentWatchLogic.resumePositionMs(recentForTitle)
    } else if (isSeries && stageEpisode == null) {
        recentSeriesResumeMs
    } else {
        0L
    }
    val primaryLabel = when {
        isSeries && stageEpisode != null && stageEpResumeMs > 0L ->
            "Continue ${stageEpisode.codeLabel} · ${clock(stageEpResumeMs)}"
        isSeries && stageEpisode != null -> "Play ${stageEpisode.codeLabel}"
        isSeries && playSeason != null && playEpisode != null -> {
            val verb = if (isSeriesResumePartial) "Continue" else "Play"
            "$verb S%02dE%02d".format(Locale.ROOT, playSeason, playEpisode)
        }
        isMovieResumePartial -> {
            val pos = localMovieProgress?.takeIf { it.partial }?.positionMs ?: recentMovieResumeMs
            if (pos > 0L) "Resume · ${clock(pos)}" else "Resume"
        }
        else -> "Play"
    }

    val effectiveBackdrop = remember(stageEpisode?.thumbnail, backdropUrl, apiUrl, failClosed) {
        val epThumb = stageEpisode?.thumbnail?.takeIf { it.isNotBlank() }
        if (epThumb != null) TvImageCache.resolveBackdropUrl(epThumb, route.imdbId, apiUrl, failClosed) else backdropUrl
    }

    val stagePreview = TvStagePreview(
        key = "detail:${route.imdbId}:${stageEpisode?.id.orEmpty()}",
        title = title,
        eyebrow = if (isSeries) "SERIES" else "MOVIE",
        subtitle = if (isSeries && stageEpisode != null) {
            "${stageEpisode.codeLabel} · ${stageEpisode.title}"
        } else {
            ""
        },
        year = year,
        runtimeMs = runtimeMs,
        remainingMs = if (isSeries) runtimeMs else remainingMs,
        rating = detail?.rating.orEmpty(),
        genres = detail?.genres.orEmpty(),
        description = if (isSeries && !stageEpisode?.overview.isNullOrBlank()) {
            stageEpisode?.overview.orEmpty()
        } else {
            detail?.description.orEmpty()
        },
        backdropUrl = effectiveBackdrop,
        logoUrl = logoUrl,
        seed = route.imdbId.hashCode().toLong(),
        badge = if (isSeries && !stageEpisode?.released.isNullOrBlank()) {
            stageEpisode?.released?.take(10).orEmpty()
        } else {
            ""
        },
    )

    val openSources = {
        model.openSourcesPicker(
            id = stageEpisode?.id?.ifBlank { detail?.id } ?: detail?.id ?: "imdb:${route.imdbId}",
            imdbId = route.imdbId,
            type = type,
            title = title,
            year = year,
            season = playSeason,
            episode = playEpisode,
        )
    }

    Box(Modifier.fillMaxSize()) {
        TvFullBleedBackdrop(
            backdropUrl = effectiveBackdrop,
            fallbackPosterUrl = fallbackPosterUrl,
            fallbackTitle = title,
            seed = route.imdbId.hashCode().toLong(),
            bottomScrimAlpha = 0.96f,
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(if (isSeries) 8.dp else 12.dp),
        ) {
            Box(Modifier.fillMaxWidth().padding(horizontal = 44.dp)) {
                if (isSeries && seasons.size > 1) {
                    TvAmbientTopBar(
                        sectionLabel = title,
                        leadingContent = {
                            TvInlineTabStrip(
                                items = seasons.map { s -> s to if (s == 0) "Specials" else "Season $s" },
                                selected = selectedSeason,
                                onSelect = { selectedSeason = it },
                                selectOnFocus = true,
                                showDivider = false,
                            )
                        },
                    )
                } else {
                    TvAmbientTopBar(sectionLabel = if (isSeries) "Series" else "Movie")
                }
            }

            LazyColumn(
                state = detailListState,
                modifier = Modifier.weight(1f).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(if (isSeries) 10.dp else 14.dp),
                contentPadding = PaddingValues(top = 2.dp, bottom = 24.dp),
            ) {
                item {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 44.dp),
                        verticalArrangement = Arrangement.spacedBy(if (isSeries) 7.dp else 10.dp),
                    ) {
                        TvFocusStageHeader(
                            stage = stagePreview,
                            maxDescriptionLines = if (isSeries) 2 else 3,
                            compact = isSeries,
                        )

                    val copyCount = localTile?.items?.size ?: detail?.libraryCopies ?: 0
                    val hasInfoChips = detail?.savedLocally == true || localTile?.allSaved == true ||
                        detail?.inLibrary == true || localTile != null || !detail?.director.isNullOrEmpty()
                    if (hasInfoChips) {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (detail?.savedLocally == true || localTile?.allSaved == true) {
                                TvMediaChip(label = "Saved Locally", highlight = true)
                            } else if (detail?.inLibrary == true || localTile != null) {
                                TvMediaChip(label = "In Library", highlight = true)
                            }
                            detail?.director?.takeIf { it.isNotEmpty() }?.let { dirs ->
                                TvMediaChip(label = "Dir. ${dirs.take(2).joinToString(", ")}")
                            }
                        }
                    }

                    // Clean primary Play pill + Sources pill + circular secondary actions
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TvFocusButton(
                            label = primaryLabel,
                            primary = true,
                            modifier = Modifier.focusRequester(primaryActionFocus),
                            onClick = {
                                if (isSeries && stageEpisode != null) {
                                    val idx = showQueueItems.indexOfFirst {
                                        it.season == stageEpisode.season && it.episode == stageEpisode.episode
                                    }
                                    if (showQueueItems.isNotEmpty() && idx >= 0) {
                                        model.startVideoQueue(
                                            items = showQueueItems,
                                            startIndex = idx,
                                            shuffle = false,
                                            label = title,
                                        )
                                    } else {
                                        model.playCatalogOrImdb(
                                            id = stageEpisode.id,
                                            imdbId = route.imdbId,
                                            type = "series",
                                            title = title,
                                            year = year,
                                            season = stageEpisode.season,
                                            episode = stageEpisode.episode,
                                        )
                                    }
                                } else if (isSeries && showQueueItems.isNotEmpty()) {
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
                        val sourcesBtnLabel = if (copyCount > 1) "Sources ($copyCount)" else "Sources"
                        TvFocusButton(
                            label = sourcesBtnLabel,
                            onClick = openSources,
                        )
                        if (isSeries && showQueueItems.size > 1) {
                            TvCircleActionButton(
                                glyph = TvGlyph.Shuffle,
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
                            TvCircleActionButton(
                                glyph = TvGlyph.Queue,
                                label = "Up Next",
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
                        TvCircleActionButton(
                            glyph = TvGlyph.Back,
                            label = "Back",
                            onClick = { model.navigateBack() },
                        )
                    }
                }
            }

            if (detailBusy) {
                item {
                    Box(Modifier.fillMaxWidth().padding(20.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(color = TvAccent)
                    }
                }
            }

            detailError?.let { err ->
                item {
                    Box(Modifier.padding(horizontal = 44.dp)) {
                        TvBanner(text = err, isError = true)
                    }
                }
            }

            // Full edge-to-edge 16:9 horizontal episode strip (zero left/right cutoff bar!)
            if (isSeries && seasonEpisodes.isNotEmpty()) {
                item {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = if (selectedSeason == 0) "Specials · ${seasonEpisodes.size} episodes" else "Season $selectedSeason · ${seasonEpisodes.size} episodes",
                            color = TvInk,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Bold,
                            modifier = Modifier.padding(horizontal = 44.dp),
                        )
                        LazyRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            contentPadding = PaddingValues(horizontal = 44.dp, vertical = 6.dp),
                        ) {
                            items(seasonEpisodes, key = { "${it.season}_${it.episode}_${it.id}" }) { ep ->
                                val epQueueIdx = showQueueItems.indexOfFirst { it.season == ep.season && it.episode == ep.episode }
                                val epQueueItem = showQueueItems.getOrNull(epQueueIdx)
                                    ?: TvVideoQueueItem.fromCatalogEpisode(
                                        imdbId = route.imdbId,
                                        showTitle = title,
                                        year = year,
                                        ep = ep,
                                    )
                                val localEpEntry = epQueueItem.entry
                                val epProgress = localEpEntry?.let { watchHistory[it.key] }
                                val epThumb = remember(ep.thumbnail, backdropUrl, apiUrl, failClosed) {
                                    if (ep.thumbnail.isNotBlank()) {
                                        TvImageCache.resolveBackdropUrl(ep.thumbnail, route.imdbId, apiUrl, failClosed)
                                    } else {
                                        backdropUrl
                                    }
                                }
                                val playEp = {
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
                                }
                                TvEpisodeBackdropCard(
                                    badge = "E${ep.episode}",
                                    title = ep.title,
                                    subtitle = if (ep.inLibrary) "${ep.codeLabel} · In library" else ep.codeLabel,
                                    imageUrl = epThumb,
                                    seed = "${route.imdbId}:${ep.season}:${ep.episode}".hashCode().toLong(),
                                    progressFraction = epProgress?.takeIf { it.durationMs > 0L }?.let {
                                        (it.positionMs.toFloat() / it.durationMs.toFloat()).coerceIn(0f, 1f)
                                    },
                                    onFocused = { focusedEpisode = ep },
                                    onClick = playEp,
                                    onLongClick = {
                                        onQuickMenu(
                                            TvQuickActionMenu(
                                                title = "${ep.codeLabel} · ${ep.title}",
                                                subtitle = title,
                                                actions = listOf(
                                                    TvQuickAction("Play Episode", primary = true, onClick = playEp),
                                                    TvQuickAction("Choose Source") {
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
                                                    TvQuickAction("Add to Up Next") { model.enqueueVideo(epQueueItem) },
                                                ),
                                            ),
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            } else if (isSeries && localTile != null && showQueueItems.isNotEmpty()) {
                val localSeasonItems = if (seasons.isEmpty()) showQueueItems else showQueueItems.filter { it.season == selectedSeason }
                item {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(
                            text = if (seasons.isNotEmpty()) "Season $selectedSeason" else "Episodes",
                            color = TvInk,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.Bold,
                        )
                        LazyRow(
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            contentPadding = PaddingValues(vertical = 4.dp),
                        ) {
                            items(localSeasonItems, key = { it.entry?.key ?: it.queueItemId }) { qItem ->
                                val e = qItem.entry
                                val epIdx = showQueueItems.indexOfFirst { it.entry?.key == e?.key }.coerceAtLeast(0)
                                val epProgress = e?.let { watchHistory[it.key] }
                                TvEpisodeBackdropCard(
                                    badge = qItem.episode?.let { "E$it" } ?: "EP",
                                    title = qItem.title,
                                    subtitle = e?.let { formatBytes(it.size) } ?: qItem.subtitle,
                                    imageUrl = backdropUrl,
                                    seed = (e?.key ?: qItem.queueItemId).hashCode().toLong(),
                                    progressFraction = epProgress?.takeIf { it.durationMs > 0L }?.let {
                                        (it.positionMs.toFloat() / it.durationMs.toFloat()).coerceIn(0f, 1f)
                                    },
                                    onFocused = {},
                                    onClick = {
                                        model.startVideoQueue(
                                            items = showQueueItems,
                                            startIndex = epIdx,
                                            shuffle = false,
                                            label = title,
                                        )
                                    },
                                    onLongClick = {
                                        onQuickMenu(
                                            TvQuickActionMenu(
                                                title = qItem.title,
                                                subtitle = title,
                                                actions = listOf(
                                                    TvQuickAction("Play Episode", primary = true) {
                                                        model.startVideoQueue(showQueueItems, startIndex = epIdx, shuffle = false, label = title)
                                                    },
                                                    TvQuickAction("Add to Up Next") { model.enqueueVideo(qItem) },
                                                ),
                                            ),
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            }

            if (!detail?.cast.isNullOrEmpty()) {
                item {
                    TvCastStrip(cast = detail?.cast.orEmpty())
                }
            }

            if (similarItems.isNotEmpty()) {
                item(key = "similar_titles") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        TvShelfHeader(
                            title = if (isSeries) "Similar Shows" else "Similar Movies",
                            modifier = Modifier.padding(horizontal = 44.dp),
                        )
                        LazyRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            contentPadding = PaddingValues(horizontal = 44.dp, vertical = 6.dp),
                        ) {
                            items(
                                items = similarItems,
                                key = { sim -> "sim_${CatalogShelfLogic.normalizedKey(sim)}" },
                            ) { sim ->
                                val simPosterUrl = remember(sim.poster, sim.imdbId, apiUrl, failClosed) {
                                    TvImageCache.resolvePosterUrl(sim.poster, sim.imdbId, apiUrl, failClosed)
                                }
                                TvCinemaPosterCard(
                                    title = sim.title,
                                    subtitle = sim.year?.toString().orEmpty(),
                                    posterUrl = simPosterUrl,
                                    monogram = sim.title.take(2).uppercase(Locale.ROOT),
                                    seed = sim.imdbId.hashCode().toLong(),
                                    thumbLookupKey = sim.imdbId,
                                    versionCount = sim.libraryCopies,
                                    showLabels = true,
                                    modifier = Modifier.width(134.dp),
                                    onClick = {
                                        model.openTitleDetail(
                                            imdbId = sim.imdbId,
                                            type = sim.type,
                                            fallbackTitle = sim.title,
                                            year = sim.year,
                                            posterUrl = sim.poster,
                                            backdropUrl = sim.backdrop,
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            }
            }
        }
    }
}

@Composable
private fun TvLibraryShowDetailScreen(
    model: TvModel,
    tileKey: String,
    onQuickMenu: (TvQuickActionMenu) -> Unit,
) {
    val catalog by model.catalog.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val settings by model.settings.collectAsState()
    val failClosed = settings.privateRouting || settings.p2pOnlyMetadata
    val tile = catalog.tileByKey(tileKey)
    val primaryActionFocus = remember { FocusRequester() }

    InitialContentFocus(60, tileKey, tile != null) {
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
    val seasons = remember(sortedEntries) {
        val raw = sortedEntries.mapNotNull { it.season }.distinct().sorted()
        raw.filter { it > 0 } + raw.filter { it == 0 }
    }
    val nextEp = remember(tile, watchHistory) { nextEpisodeForSeries(tile, watchHistory) }
    val isResumePartial = nextEp != null && watchHistory[nextEp.key]?.partial == true
    var selectedSeason by remember(tile.key, seasons) {
        mutableIntStateOf(
            nextEp?.season?.takeIf { it in seasons }
                ?: seasons.firstOrNull { it > 0 }
                ?: seasons.firstOrNull()
                ?: 1,
        )
    }
    val entriesForSeason = remember(sortedEntries, seasons, selectedSeason) {
        if (seasons.isEmpty()) sortedEntries else sortedEntries.filter { it.season == selectedSeason }
    }
    var focusedEntry by remember(tile.key, selectedSeason) { mutableStateOf<Entry?>(null) }
    val stageEntry = focusedEntry ?: nextEp ?: entriesForSeason.firstOrNull()
    val backdropUrl = remember(tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolveBackdropUrl(null, tile.imdb, apiUrl, failClosed)
    }
    val logoUrl = remember(tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolveLogoUrl(tile.imdb, apiUrl, failClosed)
    }
    val stageProgress = stageEntry?.let { watchHistory[it.key] }
    val durMs = stageProgress?.durationMs?.takeIf { it > 0L }
    val remMs = if (stageProgress?.partial == true && durMs != null) {
        (durMs - stageProgress.positionMs).coerceAtLeast(60_000L)
    } else {
        durMs
    }

    Box(Modifier.fillMaxSize()) {
        TvFullBleedBackdrop(
            backdropUrl = backdropUrl,
            fallbackTitle = tile.title,
            seed = tile.seed,
        )

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(14.dp),
            contentPadding = PaddingValues(top = 14.dp, bottom = 32.dp),
        ) {
            item {
                Box(Modifier.fillMaxWidth().padding(horizontal = 44.dp)) {
                    if (seasons.size > 1) {
                        TvAmbientTopBar(
                            sectionLabel = tile.title,
                            leadingContent = {
                                TvInlineTabStrip(
                                    items = seasons.map { s -> s to if (s == 0) "Specials" else "Season $s" },
                                    selected = selectedSeason,
                                    onSelect = { selectedSeason = it },
                                    selectOnFocus = true,
                                    showDivider = false,
                                )
                            },
                        )
                    } else {
                        TvAmbientTopBar(sectionLabel = "Library Series")
                    }
                }
            }

            item {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 44.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TvFocusStageHeader(
                        stage = TvStagePreview(
                            key = "libshow:${tile.key}:${stageEntry?.key.orEmpty()}",
                            title = tile.title,
                            eyebrow = "IN YOUR LIBRARY · SERIES",
                            subtitle = stageEntry?.let { "${it.episodeLabel} · ${it.title}" }.orEmpty(),
                            runtimeMs = durMs,
                            remainingMs = remMs,
                            description = tileFactsLine(tile),
                            backdropUrl = backdropUrl,
                            logoUrl = logoUrl,
                            seed = tile.seed,
                            badge = stageEntry?.let { formatBytes(it.size) }.orEmpty(),
                        ),
                        compact = true,
                    )
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val playTarget = stageEntry ?: nextEp
                        playTarget?.let { ep ->
                            val verb = if (watchHistory[ep.key]?.partial == true || isResumePartial) "Resume" else "Play"
                            TvFocusButton(
                                label = "$verb ${ep.episodeLabel}",
                                primary = true,
                                modifier = Modifier.focusRequester(primaryActionFocus),
                                onClick = { model.startLibrarySeriesQueue(tile, startEntry = ep, shuffle = false) },
                            )
                        }
                        if (showQueueItems.size > 1) {
                            TvCircleActionButton(
                                glyph = TvGlyph.Shuffle,
                                label = "Shuffle",
                                accent = TvAccent,
                                onClick = { model.startLibrarySeriesQueue(tile, shuffle = true) },
                            )
                        }
                        TvCircleActionButton(
                            glyph = TvGlyph.Back,
                            label = "Back",
                            onClick = { model.navigateBack() },
                            modifier = if (stageEntry == null && nextEp == null) Modifier.focusRequester(primaryActionFocus) else Modifier,
                        )
                    }
                }
            }

            item {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = if (seasons.isNotEmpty()) "Season $selectedSeason · ${entriesForSeason.size} episodes" else "${entriesForSeason.size} episodes",
                        color = TvInk,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.padding(horizontal = 44.dp),
                    )
                    LazyRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                        contentPadding = PaddingValues(horizontal = 44.dp, vertical = 6.dp),
                    ) {
                        items(entriesForSeason, key = { it.key }) { e ->
                            val prog = watchHistory[e.key]
                            TvEpisodeBackdropCard(
                                badge = e.episode?.let { "E$it" } ?: e.episodeLabel.ifBlank { "EP" },
                                title = e.title,
                                subtitle = "${e.episodeLabel} · ${formatBytes(e.size)}",
                                imageUrl = backdropUrl,
                                seed = e.key.hashCode().toLong(),
                                progressFraction = prog?.takeIf { it.durationMs > 0L }?.let {
                                    (it.positionMs.toFloat() / it.durationMs.toFloat()).coerceIn(0f, 1f)
                                },
                                onFocused = { focusedEntry = e },
                                onClick = { model.startLibrarySeriesQueue(tile, startEntry = e, shuffle = false) },
                                onLongClick = {
                                    onQuickMenu(
                                        TvQuickActionMenu(
                                            title = "${e.episodeLabel} · ${e.title}",
                                            subtitle = tile.title,
                                            actions = listOf(
                                                TvQuickAction("Play Episode", primary = true) {
                                                    model.startLibrarySeriesQueue(tile, startEntry = e, shuffle = false)
                                                },
                                                TvQuickAction("Add to Up Next") {
                                                    model.enqueueVideo(
                                                        TvVideoQueueItem.fromLibraryEntry(
                                                            entry = e,
                                                            titleOverride = "${tile.title} · ${e.episodeLabel}",
                                                            subtitle = "${e.episodeLabel} · Library",
                                                        ),
                                                    )
                                                },
                                            ),
                                        ),
                                    )
                                },
                            )
                        }
                    }
                }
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

    InitialContentFocus(60, tileKey, tile != null) {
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

    var selectedIndex by remember(tile.key) { mutableIntStateOf(0) }
    val primary = remember(tile, watchHistory, selectedIndex) {
        tile.items.getOrNull(selectedIndex)?.entry ?: primaryEntryForVideo(tile, watchHistory)
    }
    val progress = primary?.let { watchHistory[it.key] }
    val isPartial = progress?.partial == true
    val durMs = progress?.durationMs?.takeIf { it > 0L }
    val remMs = if (isPartial && durMs != null) (durMs - progress.positionMs).coerceAtLeast(60_000L) else durMs
    val backdropUrl = remember(tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolveBackdropUrl(null, tile.imdb, apiUrl, failClosed)
    }
    val logoUrl = remember(tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolveLogoUrl(tile.imdb, apiUrl, failClosed)
    }

    Box(Modifier.fillMaxSize()) {
        TvFullBleedBackdrop(
            backdropUrl = backdropUrl,
            fallbackTitle = tile.title,
            seed = tile.seed,
        )

        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(horizontal = 44.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            contentPadding = PaddingValues(top = 18.dp, bottom = 32.dp),
        ) {
            item {
                TvAmbientTopBar(sectionLabel = if (tile.kind == LibraryKind.Movie) "Library Movie" else "Library Video")
            }
            item {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    TvFocusStageHeader(
                        stage = TvStagePreview(
                            key = "libvid:${tile.key}:${primary?.key.orEmpty()}",
                            title = tile.title,
                            eyebrow = if (tile.kind == LibraryKind.Movie) "IN YOUR LIBRARY · MOVIE" else "IN YOUR LIBRARY · VIDEO",
                            year = primary?.year?.toIntOrNull(),
                            runtimeMs = durMs,
                            remainingMs = remMs,
                            description = tileFactsLine(tile),
                            backdropUrl = backdropUrl,
                            logoUrl = logoUrl,
                            seed = tile.seed,
                            badge = primary?.let { formatBytes(it.size) }.orEmpty(),
                        ),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (tile.allSaved) {
                            TvMediaChip(label = "Saved Locally", highlight = true)
                        }
                        if (tile.items.size > 1) {
                            tile.items.forEachIndexed { idx, item ->
                                TvMediaChip(
                                    label = "Version ${idx + 1} · ${formatBytes(item.entry.size)}",
                                    highlight = idx == selectedIndex,
                                    onClick = { selectedIndex = idx },
                                )
                            }
                        }
                    }
                    Row(
                        modifier = Modifier.padding(top = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        primary?.let { entry ->
                            TvFocusButton(
                                label = if (isPartial) "Resume" else "Play",
                                primary = true,
                                modifier = Modifier.focusRequester(primaryActionFocus),
                                onClick = { model.playLibraryEntry(entry, tile.title) },
                            )
                            TvCircleActionButton(
                                glyph = TvGlyph.Queue,
                                label = "Up Next",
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
                        TvCircleActionButton(
                            glyph = TvGlyph.Back,
                            label = "Back",
                            onClick = { model.navigateBack() },
                            modifier = if (primary == null) Modifier.focusRequester(primaryActionFocus) else Modifier,
                        )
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
                            .tvPanel(RoundedCornerShape(14.dp), TvCardElevated.copy(alpha = 0.86f))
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
}

@Composable
private fun TvAlbumDetailScreen(model: TvModel, tileKey: String) {
    val catalog by model.catalog.collectAsState()
    val playingTrackInfo by remember(model) {
        model.musicState
            .map { (it.currentTrack?.entry?.key) to it.playing }
            .distinctUntilChanged()
    }.collectAsState(initial = null to false)
    val (currentTrackKey, isMusicPlaying) = playingTrackInfo
    val album = catalog.albumByKey(tileKey)
    val primaryActionFocus = remember { FocusRequester() }

    InitialContentFocus(60, tileKey, album != null) {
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

    Box(Modifier.fillMaxSize()) {
        TvFullBleedBackdrop(
            backdropUrl = "",
            fallbackTitle = album.album.ifBlank { album.title },
            seed = album.seed,
            bottomScrimAlpha = 0.96f,
        )
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(horizontal = 44.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            contentPadding = PaddingValues(top = 18.dp, bottom = 32.dp),
        ) {
            item {
                TvAmbientTopBar(sectionLabel = "Album")
            }
            item {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(26.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TvPosterImage(
                        url = "",
                        fallbackTitle = album.album.ifBlank { album.title },
                        monogram = album.monogramText,
                        seed = album.seed,
                        modifier = Modifier
                            .size(184.dp)
                            .clip(RoundedCornerShape(16.dp))
                            .border(TvStrokeHairline, TvArtEdge, RoundedCornerShape(16.dp)),
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("ALBUM", color = TvBrandHover, fontSize = 11.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.2.sp)
                        Text(album.album.ifBlank { album.title }, color = TvInk, fontSize = 32.sp, fontWeight = FontWeight.ExtraBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        if (album.artist.isNotBlank()) {
                            Text(album.artist, color = TvInk.copy(alpha = 0.84f), fontSize = 17.sp, fontWeight = FontWeight.Medium)
                        }
                        Text(tileFactsLine(album), color = TvDim, fontSize = 13.sp)
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(top = 6.dp),
                        ) {
                            TvFocusButton(
                                label = "Play Album",
                                primary = true,
                                modifier = Modifier.focusRequester(primaryActionFocus),
                                onClick = { model.playAlbumTracks(album, 0) },
                            )
                            TvCircleActionButton(
                                glyph = TvGlyph.Back,
                                label = "Back",
                                onClick = { model.navigateBack() },
                            )
                        }
                    }
                }
            }
            itemsIndexed(album.items, key = { idx, it -> "${idx}_${it.entry.key}" }) { idx, item ->
                val e = item.entry
                val isCurrent = currentTrackKey == e.key
                TvFocusableCard(onClick = { model.playAlbumTracks(album, idx) }) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        Text(
                            text = trackNo(e).ifBlank { "${idx + 1}" },
                            color = if (isCurrent) TvBrandHover else TvDim,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Bold,
                            modifier = Modifier.width(34.dp),
                        )
                        Column(Modifier.weight(1f)) {
                            Text(trackName(e), color = if (isCurrent) TvBrandHover else TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                            val artist = e.music?.artist?.takeIf { it.isNotBlank() } ?: album.artist
                            if (artist.isNotBlank()) {
                                Text(artist, color = TvDim, fontSize = 13.sp)
                            }
                        }
                        Text(formatBytes(e.size), color = TvDim, fontSize = 13.sp)
                        if (isCurrent) {
                            TvBadge(if (isMusicPlaying) "Playing" else "Paused", color = TvBrandHover, background = TvBrandSoft)
                        }
                    }
                }
            }
        }
    }
}

/**
 * Velvet + Wholphin borderless poster card:
 * clean 2:3 (or 1:1 album) artwork, thin bright/violet focus ring with a small dark inset gap,
 * optional multi-version badge ("2") like Wholphin, and no cluttered corner pill overlays.
 */
@Composable
private fun TvCinemaPosterCard(
    title: String,
    subtitle: String,
    posterUrl: String,
    monogram: String,
    seed: Long,
    thumbLookupKey: String,
    modifier: Modifier = Modifier,
    square: Boolean = false,
    versionCount: Int = 0,
    showLabels: Boolean = true,
    onFocused: () -> Unit = {},
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = modifier
            .graphicsLayer {
                val s = if (focused) 1.05f else 1f
                scaleX = s
                scaleY = s
            }
            .videoReturnCard()
            .tvClickable(
                onFocused = onFocused,
                onFocusChange = { focused = it },
                onLongClick = onLongClick,
                onClick = onClick,
            ),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(if (square) 1f else 2f / 3f)
                .clip(RoundedCornerShape(8.dp)),
        ) {
            TvPosterImage(
                url = posterUrl,
                fallbackTitle = title,
                monogram = monogram,
                seed = seed,
                thumbLookupKey = thumbLookupKey,
                modifier = Modifier.fillMaxSize(),
            )
            if (versionCount > 1) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .padding(6.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .background(TvBg.copy(alpha = 0.80f))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = versionCount.toString(),
                        color = TvInk,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                    )
                }
            }
            Box(
                modifier = Modifier
                    .matchParentSize()
                    .border(
                        width = if (focused) TvStrokeFocus else TvStrokeHairline,
                        color = if (focused) TvWhite else TvArtEdge,
                        shape = RoundedCornerShape(8.dp),
                    ),
            )
        }
        if (showLabels) {
            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = title,
                    color = if (focused) TvWhite else TvInk.copy(alpha = 0.92f),
                    fontSize = 13.sp,
                    fontWeight = if (focused) FontWeight.Bold else FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (subtitle.isNotBlank()) {
                    Text(
                        text = subtitle,
                        color = TvDim,
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/**
 * Wholphin-style 16:9 wide Continue Watching card with bottom progress bar and episode subtitle.
 */
@Composable
private fun TvWideResumeCard(
    item: VideoResumeInfo,
    apiUrl: String?,
    failClosed: Boolean,
    modifier: Modifier = Modifier,
    onFocused: () -> Unit,
    onLongClick: () -> Unit,
    onClick: () -> Unit,
) {
    val backdropUrl = remember(item.tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolveBackdropUrl(null, item.tile.imdb, apiUrl, failClosed)
    }
    val fallbackPosterUrl = remember(item.tile.imdb, apiUrl, failClosed) {
        TvImageCache.resolvePosterUrl(null, item.tile.imdb, apiUrl, failClosed)
    }
    var focused by remember { mutableStateOf(false) }
    val remMs = (item.progress.durationMs - item.progress.positionMs).takeIf { item.progress.durationMs > 0L && it > 0L }
    val sub = buildList {
        if (item.entry.isEpisode && item.entry.episodeLabel.isNotBlank()) add(item.entry.episodeLabel)
        remMs?.let { add("${TvClockLogic.formatDurationShort(it)} left") }
            ?: add("At ${clock(item.progress.positionMs)}")
    }.joinToString(" · ")

    Column(
        modifier = modifier
            .width(254.dp)
            .graphicsLayer {
                val s = if (focused) 1.04f else 1f
                scaleX = s
                scaleY = s
            }
            .videoReturnCard()
            .tvClickable(
                onFocused = onFocused,
                onFocusChange = { focused = it },
                onLongClick = onLongClick,
                onClick = onClick,
            ),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 9f)
                .clip(RoundedCornerShape(12.dp)),
        ) {
            TvPosterImage(
                url = backdropUrl,
                fallbackUrl = fallbackPosterUrl,
                fallbackTitle = item.tile.title,
                monogram = item.tile.monogramText,
                seed = item.tile.seed,
                thumbLookupKey = item.tile.imdb ?: item.entry.key,
                maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                modifier = Modifier.fillMaxSize(),
            )
            Box(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .fillMaxWidth()
                    .height(4.dp)
                    .background(TvBlack.copy(alpha = 0.55f)),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(item.fraction.coerceIn(0.03f, 1f))
                        .fillMaxHeight()
                        .background(TvBrand),
                )
            }
            Box(
                modifier = Modifier
                    .matchParentSize()
                    .border(
                        width = if (focused) TvStrokeFocus else TvStrokeHairline,
                        color = if (focused) TvBrandRing else TvArtEdge,
                        shape = RoundedCornerShape(12.dp),
                    ),
            )
        }
        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = item.tile.title,
                color = if (focused) TvWhite else TvInk,
                fontSize = 14.sp,
                fontWeight = if (focused) FontWeight.Bold else FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = sub,
                color = TvDim,
                fontSize = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Wholphin-style 16:9 horizontal episode card with crisp "E1" badge and optional progress bar.
 */
@Composable
private fun TvEpisodeBackdropCard(
    badge: String,
    title: String,
    subtitle: String,
    imageUrl: String,
    seed: Long,
    progressFraction: Float?,
    onFocused: () -> Unit,
    onLongClick: () -> Unit,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .width(236.dp)
            .graphicsLayer {
                val s = if (focused) 1.04f else 1f
                scaleX = s
                scaleY = s
            }
            .videoReturnCard()
            .tvClickable(
                onFocused = onFocused,
                onFocusChange = { focused = it },
                onLongClick = onLongClick,
                onClick = onClick,
            ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 9f)
                .clip(RoundedCornerShape(12.dp)),
        ) {
            TvPosterImage(
                url = imageUrl,
                fallbackTitle = title,
                monogram = badge,
                seed = seed,
                maxWidthPx = TvImageCache.THUMB_16_9_MAX_W,
                maxHeightPx = TvImageCache.THUMB_16_9_MAX_H,
                modifier = Modifier.fillMaxSize(),
            )
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(8.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(TvBg.copy(alpha = 0.78f))
                    .padding(horizontal = 7.dp, vertical = 3.dp),
            ) {
                Text(
                    text = badge,
                    color = TvInk,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                )
            }
            if (progressFraction != null && progressFraction > 0.01f) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .fillMaxWidth()
                        .height(4.dp)
                        .background(TvBlack.copy(alpha = 0.55f)),
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth(progressFraction.coerceIn(0.03f, 1f))
                            .fillMaxHeight()
                            .background(TvBrand),
                    )
                }
            }
            Box(
                modifier = Modifier
                    .matchParentSize()
                    .border(
                        width = if (focused) TvStrokeFocus else TvStrokeHairline,
                        color = if (focused) TvBrandRing else TvArtEdge,
                        shape = RoundedCornerShape(12.dp),
                    ),
            )
        }
        Text(
            text = title,
            color = if (focused) TvWhite else TvInk.copy(alpha = 0.92f),
            fontSize = 13.sp,
            fontWeight = if (focused) FontWeight.Bold else FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (subtitle.isNotBlank()) {
            Text(
                text = subtitle,
                color = TvDim,
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Wholphin-style Cast & Crew row with clean monogram circles.
 */
@Composable
private fun TvCastStrip(cast: List<String>) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(
            text = "Cast",
            color = TvInk,
            fontSize = 16.sp,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.padding(horizontal = 44.dp),
        )
        LazyRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(14.dp),
            contentPadding = PaddingValues(horizontal = 44.dp),
        ) {
            items(cast.take(12), key = { it }) { person ->
                val initials = person.trim()
                    .split(" ")
                    .filter { it.isNotBlank() }
                    .take(2)
                    .joinToString("") { it.take(1).uppercase(Locale.ROOT) }
                    .ifBlank { "?" }
                Column(
                    modifier = Modifier.width(88.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(64.dp)
                            .clip(CircleShape)
                            .background(tvSleeveColor(person.hashCode().toLong())),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = initials,
                            color = TvInk,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                    Text(
                        text = person,
                        color = TvDim,
                        fontSize = 12.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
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
    TvCinemaPosterCard(
        title = if (tile.kind == LibraryKind.Album) tile.album.ifBlank { tile.title } else tile.title,
        subtitle = if (tile.kind == LibraryKind.Album) tile.artist else tileFactsLine(tile),
        posterUrl = posterUrl,
        monogram = tile.monogramText,
        seed = tile.seed,
        thumbLookupKey = tile.imdb ?: tile.key,
        square = tile.kind == LibraryKind.Album,
        versionCount = if (tile.kind == LibraryKind.Album) 0 else tile.items.size,
        showLabels = true,
        modifier = modifier.width(136.dp),
        onClick = onClick,
    )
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
    val sub = listOfNotNull(
        item.year?.toString(),
        item.rating.takeIf { it.isNotBlank() }?.let { "★ $it" },
    ).joinToString(" · ").ifBlank { if (item.isSeries) "Series" else "Movie" }
    TvCinemaPosterCard(
        title = item.title,
        subtitle = sub,
        posterUrl = posterUrl,
        monogram = item.title.take(2).uppercase(Locale.ROOT),
        seed = item.imdbId.hashCode().toLong(),
        thumbLookupKey = item.imdbId,
        versionCount = item.libraryCopies,
        showLabels = true,
        modifier = modifier.width(136.dp),
        onClick = onClick,
    )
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
            horizontalArrangement = Arrangement.spacedBy(32.dp),
        ) {
            // Rounded Pearl QR Mat legible from 10 feet away
            Box(
                modifier = Modifier
                    .size(228.dp)
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvPearl)
                    .padding(12.dp),
                contentAlignment = Alignment.Center,
            ) {
                val uri = info?.pairingUri.orEmpty()
                if (uri.isNotEmpty()) QrCodeView(uri, Modifier.fillMaxSize())
                else CircularProgressIndicator(color = TvBrand)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                TvBadge("READY TO CAST", color = TvAccent, background = TvAccentSoft)
                val pairCode = info?.pairCode?.trim().orEmpty()
                if (pairCode.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = "PAIR CODE",
                            color = TvDim,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 1.4.sp,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            pairCode.uppercase().forEach { ch ->
                                Box(
                                    modifier = Modifier
                                        .size(width = 40.dp, height = 48.dp)
                                        .tvPanel(RoundedCornerShape(10.dp), TvSurface),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = ch.toString(),
                                        color = TvPearl,
                                        fontSize = 24.sp,
                                        fontWeight = FontWeight.ExtraBold,
                                    )
                                }
                            }
                        }
                    }
                }
                val peers = status?.peers ?: info?.p2pPeers ?: 0L
                val free = info?.storageFreeBytes ?: 0L
                val telemetry = buildList {
                    add("$peers P2P ${if (peers == 1L) "peer" else "peers"}")
                    if (free > 0L) {
                        add(
                            if (info?.externalStorage == true) "${formatBytes(free)} external seed drive"
                            else "${formatBytes(free)} seed storage",
                        )
                    }
                }.joinToString("  ·  ")
                Text(telemetry, color = TvDim, fontSize = 14.sp)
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
                            .tvPanel(RoundedCornerShape(14.dp), if (isNow) TvBrandSoft else TvSurface)
                            .border(
                                width = if (isNow) TvStrokeHairline else 0.dp,
                                color = if (isNow) TvBrand else Color.Transparent,
                                shape = RoundedCornerShape(14.dp),
                            )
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
                                    when (item.kind) {
                                        TvVideoQueueItemKind.Local -> "Library"
                                        TvVideoQueueItemKind.DiscoverVideo -> tvSourceDisplayLabel(item.discoverSource)
                                        TvVideoQueueItemKind.External -> "External / PearTube"
                                    }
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
