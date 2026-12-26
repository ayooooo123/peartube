package com.peartube.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.RepeatMode as AnimRepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.withResumed
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.morphBackdropAlpha
import com.peartube.app.BottomCompanion
import com.peartube.app.ERROR_BANNER_AUTO_DISMISS_MS
import com.peartube.app.MainActivity
import com.peartube.app.NOTICE_BANNER_AUTO_DISMISS_MS
import com.peartube.app.Room
import com.peartube.app.Screen
import com.peartube.app.Status
import com.peartube.app.DiscoverTab
import com.peartube.app.HomeScope
import com.peartube.app.ListenTab
import com.peartube.app.RoomBack
import com.peartube.app.RoomNav
import com.peartube.app.VideoDisplayMode
import com.peartube.app.bottomCompanion
import com.peartube.app.findFragmentActivity
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.delay

@Composable
fun App(model: AppModel, player: PlayerHost) {
    val screen by model.screen.collectAsState()
    val room by model.currentRoom.collectAsState()
    val roomTabs by model.roomTabs.collectAsState()
    val roomTab = roomTabs[room] ?: 0
    val roomBack = RoomNav.back(room, roomTab)
    val catalog by model.catalog.collectAsState()
    // Watch › Home's scroll outlives a title page or See all pushed over it.
    val watchHomeList = rememberLazyListState()
    // See all's order and scroll outlive a title page pushed over it.
    val watchSeeAll = remember { WatchSeeAllMemory() }
    val status by model.status.collectAsState()
    val cast by model.cast.collectAsState()
    val castReconnecting by model.castReconnecting.collectAsState()
    val lastCastSession by model.lastCastSession.collectAsState()
    val ccStatus by model.chromecastStatus.collectAsState()
    val lanTvSession by model.lanTvSession.collectAsState()
    val lanTvReach by model.lanTvReach.collectAsState()
    val musicState by model.musicState.collectAsState()
    val activeVideo by model.activeVideo.collectAsState()
    val isVideoPlaying by model.isVideoPlaying.collectAsState()
    val videoMode by model.videoMode.collectAsState()
    val companion = bottomCompanion(
        p2pSession = cast.session,
        castReconnecting = castReconnecting,
        lastCastSession = lastCastSession,
        chromecast = ccStatus,
        lanTvSession = lanTvSession,
        lanTvUnreachable = lanTvReach.unreachable,
        video = activeVideo,
        videoMode = videoMode,
        music = musicState,
    )
    val showTvs by model.showTvsDialog.collectAsState()
    val showAdd by model.showAddSheet.collectAsState()
    val showMusicPlayer by model.showMusicPlayer.collectAsState()
    val peekTarget by model.peekTarget.collectAsState()
    val trackMenuTarget by model.trackMenuTarget.collectAsState()
    val cinemaDetailItem by model.cinemaDetailItem.collectAsState()
    val showTonightsPick by model.showTonightsPick.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val downloads by model.downloads.collectAsState()
    val vaultStatus by model.vaultStatus.collectAsState()
    val vaultBusy by model.vaultBusy.collectAsState()
    val vaultError by model.vaultError.collectAsState()
    val autoUnlockRequested by model.autoUnlockRequested.collectAsState()
    val onboardingCompleted by model.onboardingCompleted.collectAsState()
    val pairStatus by model.pairStatus.collectAsState()
    val pairBusy by model.pairBusy.collectAsState()
    val showAddDevice by model.showAddDeviceSheet.collectAsState()
    val showLinkDevice by model.showLinkDeviceSheet.collectAsState()
    val showLinkTv by model.showLinkTvSheet.collectAsState()
    val pendingMigration by model.pendingLocalMigration.collectAsState()
    val externalSearchState by model.externalSearchState.collectAsState()
    val error by model.error.collectAsState()
    val notice by model.notice.collectAsState()
    val savedNavbarStyle by model.navbarStyleName.collectAsState()
    val savedPendulumRight by model.pendulumOnRight.collectAsState()
    LaunchedEffect(savedNavbarStyle, savedPendulumRight) {
        NavbarStyle.entries.firstOrNull { it.name == savedNavbarStyle }?.let { NavbarLabState.style = it }
        NavbarLabState.pendulumOnRight = savedPendulumRight
    }
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val activeTransferCount = remember(acquireJobs, downloads) {
        acquireJobs.count { it.isActive } + downloads.size
    }
    val vaultLockedGate = vaultStatus.configured && vaultStatus.locked

    // vaultBusy is a key so a request made while an unlock or lock was in flight runs once it clears.
    LaunchedEffect(vaultLockedGate, autoUnlockRequested, vaultBusy, lifecycleOwner) {
        if (vaultLockedGate && autoUnlockRequested && !vaultBusy) {
            lifecycleOwner.lifecycle.withResumed {
                if (model.vaultStatus.value.configured && model.vaultStatus.value.locked && model.autoUnlockRequested.value && !model.vaultBusy.value) {
                    model.consumeAutoUnlockRequest()
                    val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()
                    if (activity != null && !activity.isFinishing && !activity.isDestroyed) {
                        model.unlockVaultWithBiometrics(activity)
                    }
                }
            }
        }
    }

    LaunchedEffect(vaultLockedGate) {
        if (vaultLockedGate) {
            model.dismissNotice()
        }
    }
    LaunchedEffect(notice) {
        val msg = notice ?: return@LaunchedEffect
        delay(NOTICE_BANNER_AUTO_DISMISS_MS)
        model.dismissNotice(expected = msg)
    }

    var showHood by remember { mutableStateOf(false) }
    var navExpanded by remember { mutableStateOf(false) }
    var measuredBottomChromePx by remember { mutableIntStateOf(0) }
    // Measured cast / music / toast stack under each detail screen; only the current screen's entry counts.
    val statusStackPx = remember { mutableStateMapOf<Screen, Int>() }
    LaunchedEffect(screen) { statusStackPx.keys.retainAll { it == screen } }
    val density = LocalDensity.current
    var miniCutoutProvider by remember { mutableStateOf<(() -> MiniCutoutRect?)?>(null) }
    val musicSheetOpenFraction = remember { androidx.compose.runtime.mutableFloatStateOf(0f) }

    val videoFullscreen = activeVideo != null && videoMode == VideoDisplayMode.Fullscreen
    val videoPip = activeVideo != null && videoMode == VideoDisplayMode.Pip
    val videoMini = activeVideo != null && videoMode == VideoDisplayMode.Mini
    // One per video session, like the session's host below. While the picture travels between the
    // mini player and the full page, the browsing UI stays on screen behind both.
    val videoMorph = remember(activeVideo?.playbackId, activeVideo?.entry?.key) { VideoMorphState(videoMode) }
    val videoInFlight by remember(videoMorph, activeVideo != null, videoMode) {
        derivedStateOf { activeVideo != null && videoMorph.inFlight(videoMode) }
    }
    val showBrowsing = !vaultLockedGate && !videoPip && (!videoFullscreen || videoInFlight)

    var displayedNotice by remember { mutableStateOf("") }
    LaunchedEffect(notice) {
        val msg = notice
        if (!msg.isNullOrBlank()) {
            displayedNotice = msg
        }
    }
    LaunchedEffect(error) {
        val err = error ?: return@LaunchedEffect
        delay(ERROR_BANNER_AUTO_DISMISS_MS)
        if (model.error.value == err) {
            model.error.value = null
        }
    }
    val showCinemaDetailOverlay = cinemaDetailItem != null && screen !is Screen.Play && screen != Screen.Settings
    BackHandler(
        enabled = !vaultLockedGate && !videoFullscreen && !videoPip && !showMusicPlayer &&
            (showAddDevice || showLinkDevice || showLinkTv || externalSearchState.target != null || trackMenuTarget != null || showCinemaDetailOverlay || (onboardingCompleted && (peekTarget != null || showTonightsPick || showTvs || navExpanded || showHood || showAdd || screen != Screen.Main || roomBack != RoomBack.Leave))),
    ) {
        when {
            showAddDevice -> model.closeAddDeviceSheet()
            showLinkDevice -> model.closeLinkDeviceSheet()
            showLinkTv -> model.closeLinkTvSheet()
            externalSearchState.target != null -> model.closeSourcesPicker()
            trackMenuTarget != null -> model.closeTrackMenu()
            showCinemaDetailOverlay -> model.closeCinemaDetail()
            peekTarget != null -> model.closePeek()
            showTonightsPick -> model.showTonightsPick.value = false
            showTvs -> model.cancelCast()
            navExpanded -> navExpanded = false
            showHood -> showHood = false
            showAdd -> model.closeAddSheet()
            screen != Screen.Main -> model.popScreen()
            roomBack == RoomBack.FirstTab -> model.selectRoomTab(room, 0)
            roomBack == RoomBack.DefaultRoom -> model.selectRoom(RoomNav.DEFAULT_ROOM)
        }
    }

    val browsingModifier = if (videoMini || videoInFlight) {
        Modifier
            .fillMaxSize()
            .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
            .drawWithContent {
                drawContent()
                // The full page covers the browsing UI as the picture nears it.
                if (videoMorph.inFlight(videoMode)) {
                    drawRect(Bg, alpha = morphBackdropAlpha(videoMorph.fraction(videoMode)))
                }
                val cutout = miniCutoutProvider?.invoke()
                if (cutout != null && cutout.width > 0f && cutout.height > 0f) {
                    drawRoundRect(
                        color = Color.Transparent,
                        topLeft = Offset(cutout.left, cutout.top),
                        size = Size(cutout.width, cutout.height),
                        cornerRadius = CornerRadius(cutout.cornerRadiusPx, cutout.cornerRadiusPx),
                        blendMode = BlendMode.Clear,
                    )
                }
            }
            .background(Bg)
    } else {
        Modifier
            .fillMaxSize()
            .background(Bg)
    }

    val statusBarTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBarBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    // The room header: its name, plus a row of tabs in rooms that have them.
    val roomHeaderHeight = if (RoomNav.tabs(room).isEmpty()) 58.dp else 98.dp
    val floatingTopInset = statusBarTop + roomHeaderHeight
    val fallbackBottomInset = navBarBottom + 96.dp
    val floatingBottomInset by remember(navBarBottom, fallbackBottomInset) {
        derivedStateOf {
            if (measuredBottomChromePx > 0) {
                navBarBottom + with(density) { measuredBottomChromePx.toDp() } + 28.dp
            } else {
                fallbackBottomInset
            }
        }
    }

    Box(Modifier.fillMaxSize()) {
        // Layer 1: Normal browsing UI (punches transparent rounded cutout when floating video Mini is active,
        // and subtly recesses behind the full-screen music player sheet at 120fps without recomposing)
        if (showBrowsing) {
            Box(
                browsingModifier.graphicsLayer {
                    val open = musicSheetOpenFraction.floatValue
                    if (open > 0.001f) {
                        val s = 1f - (0.045f * open)
                        scaleX = s
                        scaleY = s
                    }
                },
            ) {
                Column(Modifier.fillMaxSize()) {
                    val hasTopBanner = error != null
                    error?.let { message ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .statusBarsPadding()
                                .background(Danger.copy(alpha = 0.16f))
                                .padding(start = 16.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = message,
                                color = Ink,
                                fontSize = 13.sp,
                                modifier = Modifier.weight(1f).padding(vertical = 10.dp),
                            )
                            CinemaIcon(CloseIcon, "Dismiss error", Ink) { model.error.value = null }
                        }
                    }
                    if (!onboardingCompleted) {
                        Box(Modifier.weight(1f).fillMaxWidth()) {
                            WelcomeScreen(model)
                        }
                    } else {
                        AnimatedContent(
                            targetState = screen,
                            transitionSpec = {
                                fadeIn(tween(160)) togetherWith fadeOut(tween(120))
                            },
                            modifier = Modifier.weight(1f),
                            label = "PearTube screens",
                        ) { current ->
                            when (current) {
                                Screen.Main -> {
                                    // Content fills full viewport & scrolls smoothly underneath floating transparent bars!
                                    Box(Modifier.fillMaxSize()) {
                                        val effectiveTop = if (!hasTopBanner) floatingTopInset else roomHeaderHeight
                                        val onOpenAlbum = { key: String -> model.pushScreen(Screen.AlbumDetail(key)) }
                                        val onOpenArtist = { name: String -> model.pushScreen(Screen.ArtistDetail(name)) }
                                        val onOpenTitle = { key: String -> model.pushScreen(Screen.TitleDetail(key)) }
                                        when (room) {
                                            Room.Music -> if (roomTab == 0) {
                                                HomeScreen(
                                                    model = model,
                                                    catalog = catalog,
                                                    onOpenAlbum = onOpenAlbum,
                                                    onOpenTitle = onOpenTitle,
                                                    onOpenMusicPlayer = { model.pushScreen(Screen.MusicPlayerFull) },
                                                    onOpenLikedSongs = { model.pushScreen(Screen.LikedSongs) },
                                                    onOpenArtist = onOpenArtist,
                                                    topPadding = effectiveTop,
                                                    bottomPadding = floatingBottomInset,
                                                    scope = HomeScope.Music,
                                                )
                                            } else {
                                                ListenScreen(
                                                    model = model,
                                                    catalog = catalog,
                                                    onOpenAlbum = onOpenAlbum,
                                                    onOpenArtist = onOpenArtist,
                                                    topPadding = effectiveTop,
                                                    bottomPadding = floatingBottomInset,
                                                    tabs = MusicLibraryTabs,
                                                    onOpenForYou = { model.selectRoomTab(Room.Music, 0) },
                                                )
                                            }
                                            Room.Watch -> if (roomTab == 0) {
                                                WatchScreen(
                                                    model = model,
                                                    catalog = catalog,
                                                    onOpenTitle = onOpenTitle,
                                                    topPadding = effectiveTop,
                                                    bottomPadding = floatingBottomInset,
                                                    listState = watchHomeList,
                                                )
                                            } else {
                                                LibraryScreen(
                                                    model = model,
                                                    catalog = catalog,
                                                    onOpenTitle = onOpenTitle,
                                                    topPadding = effectiveTop,
                                                    bottomPadding = floatingBottomInset,
                                                )
                                            }
                                            Room.Creators -> if (roomTab == 0) {
                                                CreatorsFeed(
                                                    model = model,
                                                    catalog = catalog,
                                                    onOpenTitle = onOpenTitle,
                                                    topPadding = effectiveTop,
                                                    bottomPadding = floatingBottomInset,
                                                )
                                            } else {
                                                CreatorsFollowing(
                                                    model = model,
                                                    catalog = catalog,
                                                    onOpenTitle = onOpenTitle,
                                                    topPadding = effectiveTop,
                                                    bottomPadding = floatingBottomInset,
                                                )
                                            }
                                            Room.Search -> SearchScreen(
                                                model = model,
                                                catalog = catalog,
                                                onOpenAlbum = onOpenAlbum,
                                                onOpenTitle = onOpenTitle,
                                                topPadding = effectiveTop,
                                                bottomPadding = floatingBottomInset,
                                            )
                                        }

                                        RoomTopBar(
                                            room = room,
                                            tab = roomTab,
                                            status = status,
                                            activeTransferCount = activeTransferCount,
                                            applyStatusBarPadding = !hasTopBanner,
                                            showLockButton = vaultStatus.configured && !vaultStatus.locked,
                                            onLockVault = model::lockVaultNow,
                                            onSelectTab = { model.selectRoomTab(room, it) },
                                            onOpenHood = { showHood = true },
                                            modifier = Modifier.align(Alignment.TopCenter),
                                        )

                                        Box(
                                            modifier = Modifier
                                                .align(Alignment.BottomCenter)
                                                .fillMaxWidth()
                                                .padding(bottom = floatingBottomInset),
                                        ) {
                                            AutoAcquireToastBar(model)
                                        }

                                        val liveMusicProgress = if (companion == BottomCompanion.Music) {
                                            musicState.durationMs?.takeIf { it > 0L }
                                                ?.let { (musicState.positionMs.toFloat() / it).coerceIn(0f, 1f) }
                                        } else {
                                            null
                                        }
                                        PearlOrbNavigator(
                                            model = model,
                                            current = room,
                                            expanded = navExpanded,
                                            onExpandedChange = { navExpanded = it },
                                            musicProgress = liveMusicProgress,
                                            menuBadgeActive = companion is BottomCompanion.Cast || activeTransferCount > 0,
                                            companion = companion,
                                            peerCount = (status?.routes?.totalPeers ?: 0L).toInt(),
                                            onSelect = { model.selectRoom(it) },
                                            onOpenMusicFull = { model.pushScreen(Screen.MusicPlayerFull) },
                                            onOpenAdd = { model.openAddSheet() },
                                            onOpenCast = { model.openCastSheet() },
                                            onOpenHood = { showHood = true },
                                            onOpenSettings = { model.pushScreen(Screen.Settings) },
                                            onHeightChanged = { measuredBottomChromePx = it },
                                        )
                                }
                            }
                            is Screen.AlbumDetail -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        AlbumDetailScreen(
                                            model = model,
                                            album = catalog.albumByKey(current.albumKey),
                                            catalog = catalog,
                                            onBack = { model.popScreen() },
                                            onOpenArtist = { model.pushScreen(Screen.ArtistDetail(it)) },
                                            onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.ArtistDetail -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        ArtistDetailScreen(
                                            model = model,
                                            artistKey = current.artistKey,
                                            onBack = { model.popScreen() },
                                            onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.ExternalArtistDetail -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        ExternalArtistDetailScreen(
                                            model = model,
                                            catalog = catalog,
                                            browseId = current.browseId,
                                            initialName = current.name,
                                            initialArtUrl = current.artUrl,
                                            onBack = { model.popScreen() },
                                            onOpenLocalAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                                            onOpenExternalAlbum = { bid, title, artist, art ->
                                                model.openExternalAlbum(bid, title, artist, art)
                                            },
                                            onOpenExternalArtist = { bid, name, art ->
                                                model.openExternalArtist(bid, name, art)
                                            },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.ExternalAlbumDetail -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        ExternalAlbumDetailScreen(
                                            model = model,
                                            catalog = catalog,
                                            browseId = current.browseId,
                                            initialTitle = current.title,
                                            initialArtist = current.artist,
                                            initialArtUrl = current.artUrl,
                                            onBack = { model.popScreen() },
                                            onOpenExternalArtist = { bid, name, art ->
                                                model.openExternalArtist(bid, name, art)
                                            },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.TitleDetail -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        TitleDetailScreen(
                                            model = model,
                                            tile = catalog.tileByKey(current.titleKey),
                                            onBack = { model.popScreen() },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.ShelfDetail -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        ShelfDetailScreen(
                                            model = model,
                                            peer = current.peer,
                                            onBack = { model.popScreen() },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.SoulseekBrowser -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        SoulseekBrowserScreen(
                                            model = model,
                                            initialQuery = current.initialQuery,
                                            onBack = { model.popScreen() },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.ExternalVideo -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        ExternalVideoWatchScreen(
                                            model = model,
                                            url = current.url,
                                            source = current.source,
                                            initialTitle = current.title,
                                            onBack = { model.popScreen() },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.CreatorChannel -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        CreatorChannelScreen(
                                            model = model,
                                            url = current.url,
                                            source = current.source,
                                            initialName = current.name,
                                            creatorId = current.creatorId,
                                            onBack = { model.popScreen() },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.WatchSeeAll -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        WatchSeeAllScreen(
                                            model = model,
                                            catalog = catalog,
                                            kind = current.kind,
                                            memory = watchSeeAll.of(current),
                                            onOpenTitle = { key -> model.pushScreen(Screen.TitleDetail(key)) },
                                            onBack = { model.popScreen() },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            is Screen.CatalogShelfBrowse -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        CatalogShelfBrowseScreen(
                                            model = model,
                                            shelfId = current.shelfId,
                                            title = current.title,
                                            type = current.type,
                                            list = current.list,
                                            genre = current.genre,
                                            onBack = { model.popScreen() },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            Screen.MusicPlayerFull -> Box(Modifier.fillMaxSize().background(Bg))
                            Screen.LikedSongs -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        LikedSongsScreen(
                                            model = model,
                                            catalog = catalog,
                                            onBack = { model.popScreen() },
                                            onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                                            onOpenArtist = { model.pushScreen(Screen.ArtistDetail(it)) },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            Screen.Network -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        NetworkScreen(
                                            model = model,
                                            onBack = { model.popScreen() },
                                        )
                                    }
                                    FloatingStatusStack(model, companion, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) }, onHeightChanged = { statusStackPx[current] = it })
                                }
                            }
                            Screen.Settings -> SettingsScreen(model)
                            is Screen.Play -> Box(Modifier.fillMaxSize().background(Bg))
                        }
                    }
                    }
                }
                val activeCinema = cinemaDetailItem
                if (activeCinema != null && screen !is Screen.Play && screen != Screen.Settings) {
                    val inLibTile = catalog.videos.firstOrNull {
                        it.imdb.equals(activeCinema.imdbId, ignoreCase = true)
                    }
                    key(activeCinema.imdbId) {
                        ShowDetailScreen(
                            model = model,
                            item = activeCinema,
                            inLibraryTile = inLibTile,
                            onDismiss = { model.closeCinemaDetail() },
                            onOpenInLibrary = { tile ->
                                model.clearCinemaDetailStack()
                                model.pushScreen(Screen.TitleDetail(tile.key))
                            },
                            onFindOnPearTube = {
                                model.clearCinemaDetailStack()
                                model.openSearchFor(activeCinema.title, askRelays = true)
                            },
                            onSelectGenre = { genre ->
                                model.clearCinemaDetailStack()
                                model.selectRoom(Room.Watch, tab = 0)
                                model.setDiscoverTab(DiscoverTab.Cinema)
                                model.loadCinemaDiscover(genre)
                            },
                            onSearchCast = { actor ->
                                model.clearCinemaDetailStack()
                                model.openSearchFor(actor, askRelays = false)
                            },
                        )
                    }
                }

                AnimatedVisibility(
                    visible = !notice.isNullOrBlank(),
                    enter = fadeIn(tween(140)),
                    exit = fadeOut(tween(180)),
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = floatingBottomInset, start = 16.dp, end = 16.dp),
                ) {
                    val noticeText = notice ?: displayedNotice
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .cardSurface(RoundedCornerShape(14.dp))
                            .border(StrokeHairline, FloatEdge, RoundedCornerShape(14.dp))
                            .semantics { liveRegion = LiveRegionMode.Polite }
                            .clickable { model.dismissNotice() }
                            .padding(start = 16.dp, end = 8.dp, top = 10.dp, bottom = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = noticeText,
                            color = Ink,
                            fontSize = 13.5.sp,
                            lineHeight = 18.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.weight(1f),
                        )
                        CompactCinemaIcon(
                            icon = CloseIcon,
                            description = "Dismiss notice",
                            tint = Dim,
                            size = 28.dp,
                            iconSize = 16.dp,
                        ) {
                            model.dismissNotice()
                        }
                    }
                }
            }
        }

        // Layer 1.5: Full-screen Music Player overlay sheet (mounted above live browsing UI so swipe-down
        // reveals the real screen & MiniPlayerDock underneath with zero cross-fade pop)
        if (showBrowsing && showMusicPlayer) {
            MusicPlayerFullScreen(
                model = model,
                onClose = {
                    musicSheetOpenFraction.floatValue = 0f
                    model.closeMusicPlayer()
                },
                onOpenArtist = {
                    musicSheetOpenFraction.floatValue = 0f
                    model.closeMusicPlayer()
                    model.pushScreen(Screen.ArtistDetail(it))
                },
                onOpenAlbum = {
                    musicSheetOpenFraction.floatValue = 0f
                    model.closeMusicPlayer()
                    model.pushScreen(Screen.AlbumDetail(it))
                },
                onOpenFractionChanged = { musicSheetOpenFraction.floatValue = it },
            )
        }

        // Layer 2: Hoisted Video Player Session (persists NativePlayer & Surface across Fullscreen <-> Mini <-> OS PiP)
        val currentVideo = activeVideo
        if (currentVideo != null && videoMode != VideoDisplayMode.Closed) {
            key(currentVideo.playbackId, currentVideo.entry.key) {
                val miniBottomClearance = with(density) {
                    miniPlayerBottomClearance(
                        mainDockRow = if (screen == Screen.Main) measuredBottomChromePx.toDp() else null,
                        statusStack = statusStackPx[screen]?.toDp() ?: 0.dp,
                    )
                }
                VideoSessionHost(
                    model = model,
                    host = player,
                    entry = currentVideo.entry,
                    startPositionMs = currentVideo.startPositionMs,
                    playbackId = currentVideo.playbackId,
                    mode = videoMode,
                    miniBottomClearance = miniBottomClearance,
                    // The rooms' bar plays a sound-only video itself; elsewhere the video keeps its own bar.
                    soundOnlyInBar = screen == Screen.Main && companion is BottomCompanion.SoundOnlyVideo,
                    onMiniCutoutProviderChanged = { provider -> miniCutoutProvider = provider },
                    vaultLocked = vaultLockedGate,
                    morph = videoMorph,
                )
            }
        }

        // Fullscreen video auto-dismissing notice / error overlay pill
        if (!vaultLockedGate && videoFullscreen) {
            val overlayText = error ?: notice
            val isErr = error != null
            AnimatedVisibility(
                visible = !overlayText.isNullOrBlank(),
                enter = fadeIn(tween(140)),
                exit = fadeOut(tween(180)),
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .statusBarsPadding()
                    .padding(top = 56.dp, start = 20.dp, end = 20.dp),
            ) {
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(if (isErr) OverlayPanelBg else FloatingDockBg)
                        .border(
                            width = StrokeHairline,
                            color = if (isErr) Danger.copy(alpha = 0.6f) else OverVideoEdge,
                            shape = PillShape,
                        )
                        .padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = overlayText.orEmpty(),
                        color = if (isErr) Danger else Ink,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    CompactCinemaIcon(
                        icon = CloseIcon,
                        description = "Dismiss",
                        tint = if (isErr) Danger else Dim,
                        size = 28.dp,
                        iconSize = 16.dp,
                    ) {
                        if (isErr) model.error.value = null else model.dismissNotice()
                    }
                }
            }
        }

        // Volume keys over HDR video change the volume without the system panel, which would dim the video.
        val volumeLevel by player.volume.collectAsState()
        VolumeHud(
            level = volumeLevel,
            modifier = Modifier
                .align(Alignment.TopCenter)
                .statusBarsPadding()
                .padding(top = 16.dp),
        )

        // Layer 3: Opaque Vault Lock Gate rendered above hoisted video so active video/YouTube audio
        // continues seamlessly across screen lock without disposing NativePlayer.
        if (vaultLockedGate) {
            VaultLockScreen(
                busy = vaultBusy,
                pendingCount = vaultStatus.pendingCount,
                playbackActive = musicState.playing ||
                    isVideoPlaying ||
                    (currentVideo != null && videoMode != VideoDisplayMode.Closed) ||
                    companion is BottomCompanion.Cast ||
                    activeTransferCount > 0,
                vaultError = vaultError,
                onUnlock = {
                    val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()
                    if (activity != null) {
                        model.unlockVaultWithBiometrics(activity)
                    }
                },
            )
        }
    }

    if (!vaultLockedGate && !videoPip) {
        if (showHood) {
            UnderTheHoodSheet(
                model = model,
                companion = companion,
                onClose = { showHood = false },
                onOpenNetwork = {
                    showHood = false
                    model.pushScreen(Screen.Network)
                },
                onOpenSettings = {
                    showHood = false
                    model.pushScreen(Screen.Settings)
                },
                onOpenAdd = {
                    showHood = false
                    model.openAddSheet()
                },
                onOpenTvs = {
                    showHood = false
                    model.openCastSheet()
                },
            )
        }
        if (showAdd) {
            AddToLibrarySheet(
                model = model,
                onClose = { model.closeAddSheet() },
                onOpenSettings = { model.pushScreen(Screen.Settings) },
            )
        }
        if (showTvs) {
            TvsDialog(model)
        }
        if (externalSearchState.target != null) {
            ExternalSourcesSheet(model = model)
        }
        val activePeek = peekTarget
        if (activePeek != null) {
            PeekCardOverlay(
                model = model,
                catalog = catalog,
                target = activePeek,
                onDismiss = { model.closePeek() },
                onOpenTitle = { model.pushScreen(Screen.TitleDetail(it)) },
                onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
            )
        }
        val activeTrackMenu = trackMenuTarget
        if (activeTrackMenu != null) {
            TrackDetailActionSheet(
                model = model,
                catalog = catalog,
                target = activeTrackMenu,
                onDismiss = { model.closeTrackMenu() },
                onOpenLocalAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                onOpenLocalArtist = { model.pushScreen(Screen.ArtistDetail(it)) },
            )
        }
        if (showTonightsPick) {
            TonightsPickDialog(
                model = model,
                catalog = catalog,
                onDismiss = { model.showTonightsPick.value = false },
                onOpenTitle = { model.pushScreen(Screen.TitleDetail(it)) },
                onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
            )
        }
        if (showAddDevice) {
            AddDeviceSheet(
                model = model,
                onClose = model::closeAddDeviceSheet,
            )
        }
        if (showLinkDevice) {
            LinkDeviceSheet(
                model = model,
                onClose = model::closeLinkDeviceSheet,
            )
        }
        if (showLinkTv) {
            LinkTvSheet(
                model = model,
                onClose = model::closeLinkTvSheet,
            )
        }
        val incomingRequest = pairStatus.pendingRequest
        if (incomingRequest != null && !showAddDevice) {
            IncomingPairApprovalDialog(
                request = incomingRequest,
                busy = pairBusy,
                onApprove = { model.approvePairing(incomingRequest.requestId) },
                onDeny = { model.denyPairing(incomingRequest.requestId) },
            )
        }
        val migration = pendingMigration
        if (migration != null) {
            val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()
            LocalMigrationDialog(
                migration = migration,
                busy = pairBusy,
                onImport = { model.resolveLocalMigration(importLocalItems = true, activity = activity) },
                onReplace = { model.resolveLocalMigration(importLocalItems = false, activity = activity) },
                onCancel = model::dismissLocalMigration,
            )
        }
    }
}

/**
 * Official PearTube brand mark mirroring Web, Desktop, iOS, and the Android launcher icon:
 * rounded square with the crisp white play triangle (`M12 9l12 7-12 7z` on 32x32).
 */
@Composable
internal fun PearlOrb(
    size: Dp,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(percent = 26)
    Canvas(
        modifier = modifier
            .size(size)
            .clip(shape)
            .background(Brand),
    ) {
        val w = this.size.width
        val h = this.size.height
        val tri = Path().apply {
            moveTo(w * (12f / 32f), h * (9f / 32f))
            lineTo(w * (24f / 32f), h * (16f / 32f))
            lineTo(w * (12f / 32f), h * (23f / 32f))
            close()
        }
        drawPath(path = tri, color = Color.White)
    }
}

/** Music › Library: For You moved to Music › Home, so the library keeps Liked, Albums, Artists and Tracks. */
private val MusicLibraryTabs = ListenTab.entries - ListenTab.ForYou

/**
 * The room header: the room's name in large type, the vault lock and the status dot (opens the node sheet),
 * and under it the room's text tabs (Music: Home | Library, Watch: Home | My list, Creators: Feed | Following).
 */
@Composable
private fun RoomTopBar(
    room: Room,
    tab: Int,
    status: Status?,
    activeTransferCount: Int,
    applyStatusBarPadding: Boolean,
    showLockButton: Boolean,
    onLockVault: () -> Unit,
    onSelectTab: (Int) -> Unit,
    onOpenHood: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val peers = status?.routes?.totalPeers ?: 0L
    val pillLabel = when {
        activeTransferCount > 0 -> "↓ $activeTransferCount"
        peers == 1L -> "1 peer"
        peers > 1L -> "$peers peers"
        else -> "Swarm"
    }
    val statusDotColor = when {
        activeTransferCount > 0 -> Brand
        peers > 0L -> Accent
        else -> Warn
    }
    val dotAlpha = if (activeTransferCount > 0) {
        val pulse = rememberInfiniteTransition(label = "transferPulse")
        val animated by pulse.animateFloat(
            initialValue = 0.45f,
            targetValue = 1.0f,
            animationSpec = infiniteRepeatable(
                animation = tween(750),
                repeatMode = AnimRepeatMode.Reverse,
            ),
            label = "transferDotAlpha",
        )
        animated
    } else {
        1.0f
    }
    val tabs = RoomNav.tabs(room)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(
                Brush.verticalGradient(
                    0.0f to Bg,
                    0.86f to Bg,
                    0.94f to TopBarFadeMid,
                    1.0f to Color.Transparent,
                ),
            )
            .padding(bottom = 14.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (applyStatusBarPadding) Modifier.statusBarsPadding() else Modifier)
                .heightIn(min = 48.dp)
                .padding(horizontal = 20.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = room.label,
                color = Ink,
                fontSize = 28.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.7).sp,
                maxLines = 1,
                modifier = Modifier.weight(1f).semantics { heading() },
            )
            if (showLockButton) {
                TopCircleButton(
                    icon = LockIcon,
                    description = "Lock vault",
                    onClick = onLockVault,
                )
            }
            TopStatusDotCircle(
                label = pillLabel,
                dotColor = statusDotColor,
                dotAlpha = dotAlpha,
                highlighted = peers > 0L || activeTransferCount > 0,
                onClick = onOpenHood,
            )
        }
        if (tabs.isNotEmpty()) {
            RoomTabs(tabs = tabs, selected = tab, onSelect = onSelectTab)
        }
    }
}

/** A room's tabs under its title: each label with an underline under the open one. */
@Composable
internal fun RoomTabs(tabs: List<String>, selected: Int, onSelect: (Int) -> Unit, modifier: Modifier = Modifier) {
    Row(
        modifier = modifier.fillMaxWidth().padding(horizontal = 20.dp).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(26.dp),
    ) {
        tabs.forEachIndexed { index, label ->
            val open = index == selected
            // As wide as the label: the underline below fills the tab, not the row.
            Column(
                modifier = Modifier
                    .width(IntrinsicSize.Max)
                    .selectable(selected = open, role = Role.Tab, onClick = { onSelect(index) })
                    .padding(vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = label,
                    color = if (open) Ink else Dim,
                    fontSize = 17.sp,
                    fontWeight = if (open) FontWeight.SemiBold else FontWeight.Medium,
                    maxLines = 1,
                )
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(2.dp)
                        .clip(PillShape)
                        .background(if (open) Ink else Color.Transparent),
                )
            }
        }
    }
}

/** Gap between the floating video mini player and the bottom chrome under it. */
private val MiniChromeGap = 12.dp

/** Bottom padding the Main dock keeps under the row it reports through `onHeightChanged`. */
private val MainDockBottomPadding = 12.dp

/** Dock row height used on Main before the first measurement arrives. */
private val MainDockFallbackRow = 60.dp

/**
 * Bottom clearance of the floating video mini player above the navigation bar inset, from the chrome that is
 * actually on screen. On Main, [mainDockRow] is the measured dock row; music and cast live inside it, so they
 * add nothing. Off Main, [mainDockRow] is null and [statusStack] is the measured cast / music / toast stack
 * (0 when the screen has none).
 */
internal fun miniPlayerBottomClearance(mainDockRow: Dp?, statusStack: Dp): Dp =
    if (mainDockRow != null) {
        (mainDockRow.takeIf { it > 0.dp } ?: MainDockFallbackRow) + MainDockBottomPadding + MiniChromeGap
    } else {
        statusStack + MiniChromeGap
    }

@Composable
private fun FloatingStatusStack(
    model: AppModel,
    companion: BottomCompanion,
    onOpenFull: () -> Unit,
    onHeightChanged: (Int) -> Unit,
) {
    Column(Modifier.fillMaxWidth().onSizeChanged { onHeightChanged(it.height) }) {
        AutoAcquireToastBar(model)
        when (companion) {
            is BottomCompanion.Cast -> CastRemoteBar(model, companion)
            BottomCompanion.Music -> MiniPlayerDock(model, onOpenFull = onOpenFull)
            // The video's own Background audio bar floats above this stack.
            is BottomCompanion.SoundOnlyVideo, BottomCompanion.None -> Unit
        }
    }
}

@Composable
private fun TopCircleButton(
    icon: ImageVector,
    description: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(36.dp)
            .clip(CircleShape)
            .background(CardBg.copy(alpha = 0.72f))
            .semantics { contentDescription = description }
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = Ink,
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun TopStatusDotCircle(
    label: String,
    dotColor: Color,
    dotAlpha: Float,
    highlighted: Boolean,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(CardBg.copy(alpha = if (highlighted) 0.85f else 0.65f))
            .semantics { contentDescription = "Swarm status: $label" }
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(dotColor.copy(alpha = dotAlpha)),
        )
    }
}

@Composable
private fun AutoAcquireToastBar(model: AppModel) {
    val banner by model.autoAcquireBanner.collectAsState()
    AnimatedVisibility(
        visible = banner != null,
        enter = fadeIn(tween(160)),
        exit = fadeOut(tween(140)),
    ) {
        val current = banner ?: return@AnimatedVisibility
        val plan = current.plan
        val displayTitle = if (plan.artist.isNotBlank() && !plan.title.contains(plan.artist, ignoreCase = true)) {
            "${plan.artist} — ${plan.title}"
        } else {
            plan.title
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp)
                .shadow(14.dp, CardShape)
                .cardSurface(CardShape)
                .border(StrokeHairline, FloatEdge, CardShape)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(Accent),
                )
                Text(
                    text = "Saving as ${if (plan.audioOnly) "Audio" else "Video"}",
                    color = Accent,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false,
                )
                Text(
                    text = "·",
                    color = Dim,
                    fontSize = 12.sp,
                )
                Text(
                    text = displayTitle,
                    color = Ink,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .size(26.dp)
                        .clip(CircleShape)
                        .semantics { contentDescription = "Dismiss saving banner" }
                        .clickable { model.dismissAutoAcquireBanner() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = CloseIcon,
                        contentDescription = null,
                        tint = Dim,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(CardBg)
                        .clickable { model.flipAutoAcquireFormat() }
                        .padding(horizontal = 11.dp, vertical = 5.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "Flip to ${if (plan.audioOnly) "Video" else "Audio"}",
                        color = Ink,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                }
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(CardBg)
                        .clickable { model.editAutoAcquire() }
                        .padding(horizontal = 11.dp, vertical = 5.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "Edit",
                        color = Ink,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}
