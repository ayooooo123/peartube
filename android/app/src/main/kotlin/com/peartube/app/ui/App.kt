package com.peartube.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.RepeatMode as AnimRepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.ERROR_BANNER_AUTO_DISMISS_MS
import com.peartube.app.MainActivity
import com.peartube.app.NOTICE_BANNER_AUTO_DISMISS_MS
import com.peartube.app.Room
import com.peartube.app.Screen
import com.peartube.app.Status
import com.peartube.app.DiscoverTab
import com.peartube.app.VideoDisplayMode
import com.peartube.app.findFragmentActivity
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun App(model: AppModel, player: PlayerHost) {
    val screen by model.screen.collectAsState()
    val room by model.currentRoom.collectAsState()
    val catalog by model.catalog.collectAsState()
    val settings by model.settings.collectAsState()
    val cinemaDiscover by model.cinemaDiscoverData.collectAsState()
    val status by model.status.collectAsState()
    val cast by model.cast.collectAsState()
    val castReconnecting by model.castReconnecting.collectAsState()
    val lastCastSession by model.lastCastSession.collectAsState()
    val ccStatus by model.chromecastStatus.collectAsState()
    val hasCastRemote = cast.session != null || (castReconnecting && lastCastSession != null) || ccStatus.active
    val musicState by model.musicState.collectAsState()
    val activeVideo by model.activeVideo.collectAsState()
    val videoMode by model.videoMode.collectAsState()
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
    val pendingMigration by model.pendingLocalMigration.collectAsState()
    val externalSearchState by model.externalSearchState.collectAsState()
    val error by model.error.collectAsState()
    val notice by model.notice.collectAsState()
    val context = LocalContext.current
    val activeTransferCount = remember(acquireJobs, downloads) {
        acquireJobs.count { it.isActive } + downloads.size
    }
    val vaultLockedGate = vaultStatus.configured && vaultStatus.locked

    LaunchedEffect(vaultLockedGate, autoUnlockRequested) {
        if (vaultLockedGate && autoUnlockRequested && !vaultBusy) {
            model.consumeAutoUnlockRequest()
            val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()
            if (activity != null) {
                model.unlockVaultWithBiometrics(activity)
            }
        }
    }

    if (vaultLockedGate) {
        VaultLockScreen(
            busy = vaultBusy,
            pendingCount = vaultStatus.pendingCount,
            playbackActive = musicState.playing || hasCastRemote || activeTransferCount > 0,
            vaultError = vaultError,
            onUnlock = {
                val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()
                if (activity != null) {
                    model.unlockVaultWithBiometrics(activity)
                }
            },
        )
        return
    }

    var showHood by remember { mutableStateOf(false) }
    var showMenu by remember { mutableStateOf(false) }
    var measuredBottomChromePx by remember { mutableIntStateOf(0) }
    val density = LocalDensity.current
    var miniCutoutRect by remember { mutableStateOf<MiniCutoutRect?>(null) }
    val musicSheetOpenFraction = remember { androidx.compose.runtime.mutableFloatStateOf(0f) }

    val videoFullscreen = activeVideo != null && videoMode == VideoDisplayMode.Fullscreen
    val videoPip = activeVideo != null && videoMode == VideoDisplayMode.Pip
    val videoMini = activeVideo != null && videoMode == VideoDisplayMode.Mini
    val showBrowsing = !videoFullscreen && !videoPip

    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(notice, showBrowsing) {
        val msg = notice ?: return@LaunchedEffect
        if (showBrowsing) {
            val showJob = launch {
                snackbar.showSnackbar(msg, duration = SnackbarDuration.Indefinite)
            }
            delay(NOTICE_BANNER_AUTO_DISMISS_MS)
            snackbar.currentSnackbarData?.dismiss()
            showJob.cancel()
        } else {
            delay(NOTICE_BANNER_AUTO_DISMISS_MS)
        }
        if (model.notice.value == msg) {
            model.notice.value = null
        }
    }
    LaunchedEffect(error) {
        val err = error ?: return@LaunchedEffect
        delay(ERROR_BANNER_AUTO_DISMISS_MS)
        if (model.error.value == err) {
            model.error.value = null
        }
    }
    LaunchedEffect(videoMode) {
        if (videoMode != VideoDisplayMode.Mini) {
            miniCutoutRect = null
        }
    }

    BackHandler(
        enabled = !videoFullscreen && !videoPip && !showMusicPlayer &&
            (showAddDevice || showLinkDevice || externalSearchState.target != null || trackMenuTarget != null || cinemaDetailItem != null || (onboardingCompleted && (peekTarget != null || showTonightsPick || showTvs || showMenu || showHood || showAdd || screen != Screen.Main || room != Room.Home))),
    ) {
        when {
            showAddDevice -> model.closeAddDeviceSheet()
            showLinkDevice -> model.closeLinkDeviceSheet()
            externalSearchState.target != null -> model.closeSourcesPicker()
            trackMenuTarget != null -> model.closeTrackMenu()
            cinemaDetailItem != null -> model.closeCinemaDetail()
            peekTarget != null -> model.closePeek()
            showTonightsPick -> model.showTonightsPick.value = false
            showTvs -> model.cancelCast()
            showMenu -> showMenu = false
            showHood -> showHood = false
            showAdd -> model.closeAddSheet()
            screen != Screen.Main -> model.popScreen()
            room != Room.Home -> model.selectRoom(Room.Home)
        }
    }

    val browsingModifier = if (videoMini && miniCutoutRect != null) {
        val cutout = miniCutoutRect
        Modifier
            .fillMaxSize()
            .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
            .drawWithContent {
                drawContent()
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
    val floatingTopInset = statusBarTop + 58.dp
    val fallbackBottomInset = navBarBottom + 92.dp +
        (if (musicState.hasQueue || hasCastRemote) 68.dp else 0.dp)
    val floatingBottomInset by remember(fallbackBottomInset) {
        derivedStateOf {
            if (measuredBottomChromePx > 0) with(density) { measuredBottomChromePx.toDp() } else fallbackBottomInset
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
                // LUMEN subtle ambient top radial room wash
                AmbientRoomWash(room = room)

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
                                        val effectiveTop = if (!hasTopBanner) floatingTopInset else 58.dp
                                        val homeTopPadding = effectiveTop
                                        val homeHeroTopInset = if (!hasTopBanner) statusBarTop + 52.dp else 52.dp
                                        when (room) {
                                            Room.Home -> HomeScreen(
                                                model = model,
                                                catalog = catalog,
                                                onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                                                onOpenTitle = { model.pushScreen(Screen.TitleDetail(it)) },
                                                onOpenMusicPlayer = { model.pushScreen(Screen.MusicPlayerFull) },
                                                onOpenLikedSongs = { model.pushScreen(Screen.LikedSongs) },
                                                onOpenArtist = { model.pushScreen(Screen.ArtistDetail(it)) },
                                                topPadding = homeTopPadding,
                                                heroTopInset = homeHeroTopInset,
                                                bottomPadding = floatingBottomInset,
                                            )
                                            Room.Watch, Room.Library, Room.Discover -> WatchScreen(
                                                model = model,
                                                catalog = catalog,
                                                onOpenTitle = { model.pushScreen(Screen.TitleDetail(it)) },
                                                embedded = false,
                                                topPadding = effectiveTop,
                                                bottomPadding = floatingBottomInset,
                                            )
                                            Room.Listen -> ListenScreen(
                                                model = model,
                                                catalog = catalog,
                                                onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                                                onOpenArtist = { model.pushScreen(Screen.ArtistDetail(it)) },
                                                embedded = false,
                                                topPadding = effectiveTop,
                                                bottomPadding = floatingBottomInset,
                                            )
                                            Room.Search -> SearchScreen(
                                                model = model,
                                                catalog = catalog,
                                                onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                                                onOpenTitle = { model.pushScreen(Screen.TitleDetail(it)) },
                                                topPadding = effectiveTop,
                                                bottomPadding = floatingBottomInset,
                                            )
                                        }

                                        // Single-row contextual top header (zero permanent logo chrome stack)
                                        val homeHeroBleed = false
                                        RoomTopBar(
                                            room = room,
                                            homeHasHero = homeHeroBleed,
                                            status = status,
                                            activeTransferCount = activeTransferCount,
                                            applyStatusBarPadding = !hasTopBanner,
                                            showLockButton = vaultStatus.configured && !vaultStatus.locked,
                                            onLockVault = model::lockVaultNow,
                                            onOpenAdd = { model.openAddSheet() },
                                            onToggleSearch = { model.toggleSearchRoom() },
                                            onOpenHood = { showHood = true },
                                            modifier = Modifier.align(Alignment.TopCenter),
                                        )

                                    // Floating Bottom Stack: measured dynamically with onSizeChanged before navigationBarsPadding
                                    Column(
                                        modifier = Modifier
                                            .align(Alignment.BottomCenter)
                                            .fillMaxWidth()
                                            .onSizeChanged { size ->
                                                if (measuredBottomChromePx != size.height) {
                                                    measuredBottomChromePx = size.height
                                                }
                                            }
                                            .background(
                                                Brush.verticalGradient(
                                                    0.0f to Color.Transparent,
                                                    0.45f to BottomScrimStrong,
                                                    1.0f to Bg,
                                                ),
                                            )
                                            .navigationBarsPadding(),
                                    ) {
                                        AutoAcquireToastBar(model)
                                        if (hasCastRemote) {
                                            CastRemoteBar(model)
                                        }
                                        if (musicState.hasQueue) {
                                            MiniPlayerDock(model, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
                                        }
                                        BottomRoomsBar(
                                            current = room,
                                            menuBadgeActive = hasCastRemote || activeTransferCount > 0,
                                            onSelect = { model.selectRoom(it) },
                                            onOpenMenu = { showMenu = true },
                                            onOpenLiked = { model.pushScreen(Screen.LikedSongs) },
                                            onOpenAdd = { model.openAddSheet() },
                                            onOpenCast = { model.openCastSheet() },
                                            onOpenHood = { showHood = true },
                                            onOpenSettings = { model.pushScreen(Screen.Settings) },
                                            onFocusSearch = { model.selectRoom(Room.Search, focusSearch = true) },
                                        )
                                    }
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
                                }
                            }
                            is Screen.ArtistDetail -> {
                                Column(Modifier.fillMaxSize().navigationBarsPadding()) {
                                    Box(Modifier.weight(1f).fillMaxWidth()) {
                                        ArtistDetailScreen(
                                            model = model,
                                            artist = catalog.artistByKey(current.artistKey),
                                            onBack = { model.popScreen() },
                                            onOpenAlbum = { model.pushScreen(Screen.AlbumDetail(it)) },
                                        )
                                    }
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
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
                                    FloatingStatusStack(model, musicState.hasQueue, onOpenFull = { model.pushScreen(Screen.MusicPlayerFull) })
                                }
                            }
                            Screen.Settings -> SettingsScreen(model)
                            is Screen.Play -> Box(Modifier.fillMaxSize().background(Bg))
                        }
                    }
                    }
                }
                SnackbarHost(
                    snackbar,
                    Modifier
                        .align(Alignment.BottomCenter)
                        .navigationBarsPadding()
                        .padding(bottom = 86.dp, start = 16.dp, end = 16.dp),
                )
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
                val extraBottomDp = remember(screen, musicState.hasQueue, hasCastRemote) {
                    var total = 18
                    if (screen == Screen.Main) total += 76
                    if (musicState.hasQueue && screen != Screen.MusicPlayerFull && screen != Screen.Settings) total += 68
                    if (hasCastRemote && screen != Screen.MusicPlayerFull && screen != Screen.Settings) total += 56
                    total.dp
                }
                VideoSessionHost(
                    model = model,
                    host = player,
                    entry = currentVideo.entry,
                    startPositionMs = currentVideo.startPositionMs,
                    playbackId = currentVideo.playbackId,
                    mode = videoMode,
                    miniBottomClearance = extraBottomDp,
                    onMiniCutoutChanged = { rect -> miniCutoutRect = rect },
                )
            }
        }

        // Fullscreen video auto-dismissing notice / error overlay pill
        if (videoFullscreen) {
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
                            width = 1.dp,
                            color = if (isErr) Danger.copy(alpha = 0.6f) else FloatingDockBorder,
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
                        if (isErr) model.error.value = null else model.notice.value = null
                    }
                }
            }
        }
    }

    if (!videoPip) {
        if (showMenu) {
            CinemaMenuOverlay(
                hasCast = hasCastRemote,
                activeTransfers = activeTransferCount,
                peerCount = (status?.peers ?: 0L).toInt(),
                onDismiss = { showMenu = false },
                onSearch = {
                    showMenu = false
                    model.selectRoom(Room.Search, focusSearch = true)
                },
                onAddLink = {
                    showMenu = false
                    model.openAddSheet()
                },
                onCast = {
                    showMenu = false
                    model.openCastSheet()
                },
                onDevices = {
                    showMenu = false
                    model.openAddDeviceSheet()
                },
                onHood = {
                    showMenu = false
                    showHood = true
                },
                onSettings = {
                    showMenu = false
                    model.pushScreen(Screen.Settings)
                },
            )
        }
        if (showHood) {
            UnderTheHoodSheet(
                model = model,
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
        if (externalSearchState.target != null) {
            ExternalSourcesSheet(model = model)
        }
        if (showTvs) {
            TvsDialog(model)
        }
        val activeCinema = cinemaDetailItem
        if (activeCinema != null) {
            val inLibTile = catalog.videos.firstOrNull {
                it.imdb.equals(activeCinema.imdbId, ignoreCase = true)
            }
            DiscoverCinemaSheet(
                model = model,
                item = activeCinema,
                inLibraryTile = inLibTile,
                onDismiss = { model.closeCinemaDetail() },
                onOpenInLibrary = { tile ->
                    model.closeCinemaDetail()
                    model.pushScreen(Screen.TitleDetail(tile.key))
                },
                onFindOnPearTube = {
                    model.closeCinemaDetail()
                    model.openSearchFor(activeCinema.title, askRelays = true)
                },
                onSelectGenre = { genre ->
                    model.closeCinemaDetail()
                    model.selectRoom(Room.Discover)
                    model.setDiscoverTab(DiscoverTab.Cinema)
                    model.loadCinemaDiscover(genre)
                },
                onSearchCast = { actor ->
                    model.closeCinemaDetail()
                    model.openSearchFor(actor, askRelays = false)
                },
            )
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
 * Luminous 3D Pearl Orb (warm ivory highlight -> soft pearl -> subtle obsidian rim).
 */
@Composable
internal fun PearlOrb(
    size: Dp,
    modifier: Modifier = Modifier,
) {
    Canvas(
        modifier = modifier
            .size(size)
            .shadow(elevation = 6.dp, shape = CircleShape)
            .clip(CircleShape)
            .border(0.75.dp, GlassBorder, CircleShape),
    ) {
        val w = this.size.width
        val h = this.size.height
        val r = maxOf(w, h) * 0.72f
        drawCircle(
            brush = Brush.radialGradient(
                0.0f to PearlHighlight,
                0.38f to Pearl,
                0.76f to PearlMid,
                1.0f to PearlRim,
                center = Offset(w * 0.32f, h * 0.28f),
                radius = r.coerceAtLeast(1f),
            ),
        )
    }
}

@Composable
private fun AmbientRoomWash(room: Room) {
    val primaryGlow = when (room) {
        Room.Discover -> AmbientBrandGlow
        Room.Library, Room.Listen, Room.Watch -> AmbientAccentGlow
        Room.Home, Room.Search -> AmbientPearlGlow
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(260.dp)
            .background(
                Brush.verticalGradient(
                    0.0f to primaryGlow,
                    0.55f to primaryGlow.copy(alpha = 0.04f),
                    1.0f to Color.Transparent,
                ),
            ),
    )
}

/**
 * Single-row contextual LUMEN top header:
 * - Home (with Hero): floats ONLY quiet 36dp Search + live Status pill at top-right over hero fade
 * - Home (empty): PearTube title + Search + Status pill
 * - Discover: bold "Discover" + Search + Status pill
 * - Library: bold "Library" + circular + Add + Search + compact Status dot circle
 * - Search: circular Back + bold "Search" + compact Status dot circle
 */
@Composable
private fun RoomTopBar(
    room: Room,
    homeHasHero: Boolean,
    status: Status?,
    activeTransferCount: Int,
    applyStatusBarPadding: Boolean,
    showLockButton: Boolean,
    onLockVault: () -> Unit,
    onOpenAdd: () -> Unit,
    onToggleSearch: () -> Unit,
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

    val solidHeader = !homeHasHero
    val headerBrush = if (solidHeader) {
        Brush.verticalGradient(
            0.0f to Bg,
            0.86f to Bg,
            0.94f to TopBarFadeMid,
            1.0f to Color.Transparent,
        )
    } else {
        Brush.verticalGradient(
            0.0f to Bg.copy(alpha = 0.78f),
            0.60f to Bg.copy(alpha = 0.36f),
            1.0f to Color.Transparent,
        )
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(headerBrush)
            .padding(bottom = if (solidHeader) 14.dp else 4.dp),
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
            when (room) {
                Room.Home -> {
                    if (!homeHasHero) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(9.dp),
                        ) {
                            PearlOrb(size = 24.dp)
                            Text(
                                text = "PearTube",
                                color = Ink,
                                fontSize = 22.sp,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = (-0.5).sp,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }
                    Spacer(Modifier.weight(1f))
                    if (showLockButton) {
                        TopCircleButton(
                            icon = LockIcon,
                            description = "Lock vault",
                            onClick = onLockVault,
                        )
                    }
                    TopStatusPill(
                        label = pillLabel,
                        dotColor = statusDotColor,
                        dotAlpha = dotAlpha,
                        highlighted = peers > 0L || activeTransferCount > 0,
                        onClick = onOpenHood,
                    )
                }
                Room.Watch, Room.Library, Room.Discover -> {
                    Text(
                        text = "Watch",
                        color = Ink,
                        fontSize = 28.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.7).sp,
                        maxLines = 1,
                        modifier = Modifier.weight(1f),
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
                Room.Listen -> {
                    Text(
                        text = "Listen",
                        color = Ink,
                        fontSize = 28.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.7).sp,
                        maxLines = 1,
                        modifier = Modifier.weight(1f),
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
                Room.Search -> {
                    Text(
                        text = "Find",
                        color = Ink,
                        fontSize = 28.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.7).sp,
                        maxLines = 1,
                        modifier = Modifier.weight(1f),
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
            }
        }
    }
}

@Composable
private fun FloatingStatusStack(
    model: AppModel,
    hasMusicQueue: Boolean,
    onOpenFull: () -> Unit,
) {
    Column(Modifier.fillMaxWidth()) {
        AutoAcquireToastBar(model)
        CastRemoteBar(model)
        if (hasMusicQueue) {
            MiniPlayerDock(model, onOpenFull = onOpenFull)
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
            .background(GlassBg)
            .border(0.75.dp, GlassBorder, CircleShape)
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
private fun TopStatusPill(
    label: String,
    dotColor: Color,
    dotAlpha: Float,
    highlighted: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .height(36.dp)
            .clip(PillShape)
            .background(GlassBg)
            .border(
                width = 0.75.dp,
                color = if (highlighted) FloatingDockBorder else GlassBorder,
                shape = PillShape,
            )
            .semantics { contentDescription = "Swarm status: $label" }
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(dotColor.copy(alpha = dotAlpha)),
        )
        Text(
            text = label,
            color = Ink,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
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
            .size(36.dp)
            .clip(CircleShape)
            .background(GlassBg)
            .border(
                width = 0.75.dp,
                color = if (highlighted) FloatingDockBorder else GlassBorder,
                shape = CircleShape,
            )
            .semantics { contentDescription = "Swarm status: $label" }
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(9.dp)
                .clip(CircleShape)
                .background(dotColor.copy(alpha = dotAlpha)),
        )
    }
}

private data class DockRoomTab(
    val room: Room,
    val label: String,
    val icon: ImageVector,
)

private val DOCK_TABS = listOf(
    DockRoomTab(Room.Home, "Home", HomeIcon),
    DockRoomTab(Room.Watch, "Watch", WatchIcon),
    DockRoomTab(Room.Listen, "Listen", ListenIcon),
    DockRoomTab(Room.Search, "Find", SearchIcon),
)

private data class TabQuickAction(
    val label: String,
    val icon: ImageVector,
    val onClick: () -> Unit,
)

/**
 * Floating 4-tab spatial full-capsule bottom dock matching iOS LUMEN v2:
 * Home | Watch | Listen | Find + detached Menu circle, with Prototype 1 quasimodal
 * long-press quick menus blooming directly above each tab.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BottomRoomsBar(
    current: Room,
    menuBadgeActive: Boolean,
    onSelect: (Room) -> Unit,
    onOpenMenu: () -> Unit,
    onOpenLiked: () -> Unit,
    onOpenAdd: () -> Unit,
    onOpenCast: () -> Unit,
    onOpenHood: () -> Unit,
    onOpenSettings: () -> Unit,
    onFocusSearch: () -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    var menuTab by remember { mutableStateOf<Room?>(null) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp)
            .padding(bottom = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .height(56.dp)
                .shadow(20.dp, PillShape)
                .clip(PillShape)
                .background(FloatingDockBg)
                .border(1.dp, FloatingDockBorder, PillShape)
                .padding(horizontal = 5.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            DOCK_TABS.forEach { tab ->
                val isSelected = when (tab.room) {
                    Room.Watch -> current == Room.Watch || current == Room.Library || current == Room.Discover
                    else -> current == tab.room
                }
                val tint = if (isSelected) Pearl else Dim
                val actions = when (tab.room) {
                    Room.Home -> listOf(
                        TabQuickAction("Liked Songs", HeartFilledIcon, onOpenLiked),
                        TabQuickAction("Swarm status", ShareIcon, onOpenHood),
                        TabQuickAction("Settings", SettingsIcon, onOpenSettings),
                    )
                    Room.Watch -> listOf(
                        TabQuickAction("Watch cinema", WatchIcon) { onSelect(Room.Watch) },
                        TabQuickAction("Cast to TV", TvIcon, onOpenCast),
                        TabQuickAction("Add link", AddIcon, onOpenAdd),
                    )
                    Room.Listen -> listOf(
                        TabQuickAction("Liked Songs", HeartFilledIcon, onOpenLiked),
                        TabQuickAction("Listen hub", ListenIcon) { onSelect(Room.Listen) },
                        TabQuickAction("Add music", AddIcon, onOpenAdd),
                    )
                    Room.Search -> listOf(
                        TabQuickAction("Find media", SearchIcon, onFocusSearch),
                        TabQuickAction("Add link", AddIcon, onOpenAdd),
                        TabQuickAction("Cast to TV", TvIcon, onOpenCast),
                    )
                    else -> emptyList()
                }
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight(),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .clip(PillShape)
                            .background(if (isSelected) GlassHighlight else Color.Transparent)
                            .semantics {
                                role = Role.Tab
                                selected = isSelected
                            }
                            .combinedClickable(
                                onClick = {
                                    if (!isSelected) {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    }
                                    onSelect(tab.room)
                                },
                                onLongClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    menuTab = tab.room
                                },
                            )
                            .padding(vertical = 3.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Icon(
                            imageVector = tab.icon,
                            contentDescription = null,
                            tint = tint,
                            modifier = Modifier.size(19.dp),
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = tab.label,
                            color = tint,
                            fontSize = 10.sp,
                            fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    DropdownMenu(
                        expanded = menuTab == tab.room && actions.isNotEmpty(),
                        onDismissRequest = { menuTab = null },
                        containerColor = FloatingDockBg,
                    ) {
                        actions.forEach { act ->
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        text = act.label,
                                        color = Ink,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                },
                                leadingIcon = {
                                    Icon(
                                        imageVector = act.icon,
                                        contentDescription = null,
                                        tint = Pearl,
                                        modifier = Modifier.size(18.dp),
                                    )
                                },
                                onClick = {
                                    menuTab = null
                                    act.onClick()
                                },
                            )
                        }
                    }
                }
            }
        }

        Box(
            modifier = Modifier
                .size(56.dp)
                .shadow(20.dp, CircleShape)
                .clip(CircleShape)
                .background(FloatingDockBg)
                .border(1.dp, FloatingDockBorder, CircleShape)
                .testTag(ContractIds.navMenu)
                .semantics { contentDescription = "Menu" }
                .clickable(onClick = onOpenMenu),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = MenuIcon,
                contentDescription = "Menu",
                tint = Ink,
                modifier = Modifier.size(22.dp),
            )
            if (menuBadgeActive) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = 12.dp, end = 12.dp)
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(Accent),
                )
            }
        }
    }
}

@Composable
private fun CinemaMenuOverlay(
    hasCast: Boolean,
    activeTransfers: Int,
    peerCount: Int,
    onDismiss: () -> Unit,
    onSearch: () -> Unit,
    onAddLink: () -> Unit,
    onCast: () -> Unit,
    onDevices: () -> Unit,
    onHood: () -> Unit,
    onSettings: () -> Unit,
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg.copy(alpha = 0.68f))
            .clickable(onClick = onDismiss),
        contentAlignment = Alignment.BottomCenter,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PanelShape)
                .background(OverlayPanelBg)
                .border(1.dp, FloatingDockBorder, PanelShape)
                .clickable(enabled = false) {}
                .navigationBarsPadding()
                .padding(horizontal = 18.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Menu", color = Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                CinemaIcon(CloseIcon, "Close menu", Dim, onClick = onDismiss)
            }
            CinemaMenuRow(SearchIcon, "Search & Find", "Library, movies, Soulseek, YouTube, relays", BrandHover, onSearch)
            CinemaMenuRow(
                AddIcon,
                "Add Link",
                if (activeTransfers > 0) "$activeTransfers active transfer(s)" else "Paste a channel, magnet, or page link",
                Pearl,
                onAddLink,
            )
            CinemaMenuRow(
                TvIcon,
                "TVs & Cast",
                if (hasCast) "Connected to TV receiver" else "Find or pair a nearby TV",
                if (hasCast) Accent else Ink,
                onCast,
            )
            CinemaMenuRow(QrCodeIcon, "Devices & Pairing", "Link a phone, Mac, or TV via QR", Ink, onDevices)
            CinemaMenuRow(InfoIcon, "Under the Hood", "$peerCount peer(s) connected", if (peerCount > 0) Accent else Dim, onHood)
            CinemaMenuRow(SettingsIcon, "Settings & Vault", "Sources, privacy, relay mode & storage", Ink, onSettings)
        }
    }
}

@Composable
private fun CinemaMenuRow(
    icon: ImageVector,
    title: String,
    subtitle: String,
    tint: Color,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardBg)
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(ControlShape)
                .background(CardElevated),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(19.dp))
        }
        Column(Modifier.weight(1f)) {
            Text(title, color = Ink, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold)
            Text(subtitle, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Icon(ChevronRightIcon, contentDescription = null, tint = Dim, modifier = Modifier.size(18.dp))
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
                .clip(CardShape)
                .background(FloatingDockBg)
                .border(1.dp, FloatingDockBorder, CardShape)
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
                        .background(GlassBg)
                        .border(0.75.dp, GlassBorder, PillShape)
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
                        .background(GlassBg)
                        .border(0.75.dp, GlassBorder, PillShape)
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
