package com.peartube.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.CastReceiver
import com.peartube.shared.clock
import kotlinx.coroutines.delay
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * TVs & Cast sheet: tactile remote console for active PearTube TV or Chromecast sessions,
 * Chromecast/Google Cast devices, PearTube TV receivers, and quick pairing.
 * Never displays a TV's network address.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TvsDialog(model: AppModel) {
    val cast by model.cast.collectAsState()
    val castReconnecting by model.castReconnecting.collectAsState()
    val lastCastSession by model.lastCastSession.collectAsState()
    val pending by model.pendingCast.collectAsState()
    val ccDevices by model.chromecastDevices.collectAsState()
    val ccStatus by model.chromecastStatus.collectAsState()
    val ccScanning by model.chromecastScanning.collectAsState()
    val ccBusy by model.chromecastBusy.collectAsState()
    val ccStatusText by model.chromecastStatusText.collectAsState()
    val ccError by model.chromecastError.collectAsState()
    val lanTvDevices by model.lanTvDevices.collectAsState()
    val lanTvSession by model.lanTvSession.collectAsState()
    var scanner by remember { mutableStateOf(false) }
    var pairCode by remember { mutableStateOf("") }
    var forgetTarget by remember { mutableStateOf<CastReceiver?>(null) }
    var discardPrompt by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        model.discoverChromecasts(force = false)
        model.discoverLanTvDevices()
        while (true) {
            model.refreshCast()
            model.refreshChromecastStatus()
            model.refreshLanTvSession()
            delay(3_000)
        }
    }

    fun requestClose() {
        if (pairCode.isNotBlank()) discardPrompt = true else model.cancelCast()
    }

    ModalBottomSheet(
        onDismissRequest = ::requestClose,
        modifier = Modifier.statusBarsPadding(),
        containerColor = Bg,
        dragHandle = {
            Box(
                modifier = Modifier
                    .padding(top = 10.dp, bottom = 6.dp)
                    .size(width = 36.dp, height = 4.dp)
                    .clip(PillShape)
                    .background(Line),
            )
        },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        if (scanner) {
            QrScannerView(
                onScanned = {
                    scanner = false
                    model.pairCastByUriOrHost(it)
                },
                onClose = { scanner = false },
            )
        } else {
            val reconnecting = cast.session == null && castReconnecting
            val session = cast.session ?: lastCastSession.takeIf { reconnecting }
            LazyColumn(
                modifier = Modifier.fillMaxWidth().navigationBarsPadding(),
                contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 4.dp, bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                // Sheet header
                item(key = "cast-header") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = pending?.let { "Play on a TV" } ?: "Cast & TVs",
                                color = Ink,
                                fontSize = 22.sp,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = (-0.3).sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            pending?.let {
                                Text(
                                    text = it.title,
                                    color = Dim,
                                    fontSize = 13.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .background(CardElevated)
                                .border(0.75.dp, GlassBorder, CircleShape)
                                .clickable { requestClose() },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(CloseIcon, contentDescription = "Close TVs", tint = Ink, modifier = Modifier.size(18.dp))
                        }
                    }
                }

                // Quick "This phone" option when invoked from a playback picker
                if (pending != null) {
                    item(key = "cast-this-phone") {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardElevated)
                                .border(0.75.dp, GlassBorder, CardShape)
                                .clickable { model.playPendingOnThisPhone() }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(38.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Pearl.copy(alpha = 0.14f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(PlayIcon, null, tint = Pearl, modifier = Modifier.size(18.dp))
                            }
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                Text("This phone", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                                Text("Play locally on this screen", color = Dim, fontSize = 12.sp, maxLines = 1)
                            }
                            Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
                        }
                    }
                }

                // Active PearTube TV Remote Console
                if (session != null) {
                    val state = session.state
                    val duration = state.durationMs ?: 0L
                    val title = state.entry?.title?.ifBlank { session.receiverName } ?: session.receiverName
                    item(key = "cast-active-peartube") {
                        CastRemoteConsoleCard(
                            statusDotColor = if (reconnecting) Warn else Accent,
                            statusText = if (reconnecting) "RECONNECTING · ${session.receiverName}" else "PEARTUBE TV · ${session.receiverName}",
                            modeBadge = if (reconnecting) "Reconnecting" else "P2P Direct",
                            modeBadgeColor = if (reconnecting) Warn else Accent,
                            title = title,
                            errorText = state.error,
                            positionMs = state.positionMs,
                            durationMs = duration,
                            playing = state.playing,
                            skipSeconds = 10,
                            onSeekMs = { targetMs ->
                                model.sendCastControl(JSONObject().put("action", "seek").put("positionMs", targetMs))
                            },
                            onSkipBack = {
                                model.sendCastControl(JSONObject().put("action", "skip").put("deltaMs", -10_000))
                            },
                            onTogglePlay = {
                                model.sendCastControl(JSONObject().put("action", "togglePlay"))
                            },
                            onSkipForward = {
                                model.sendCastControl(JSONObject().put("action", "skip").put("deltaMs", 10_000))
                            },
                            onStop = { model.stopCasting() },
                            footer = {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    CastSecondaryPill(
                                        label = "Play on phone",
                                        tint = Pearl,
                                        background = Pearl.copy(alpha = 0.12f),
                                        border = Pearl.copy(alpha = 0.25f),
                                        modifier = Modifier.weight(1f),
                                        onClick = { model.switchCastToPhone() },
                                    )
                                    CastSecondaryPill(
                                        label = "Leave playing",
                                        tint = Dim,
                                        background = CardBg,
                                        border = GlassBorder,
                                        modifier = Modifier.weight(1f),
                                        onClick = { model.detachCasting() },
                                    )
                                }
                            },
                        )
                    }
                }

                // Active Apple TV (PearTube TV) Remote Console
                lanTvSession?.takeIf { it.active }?.let { tvSession ->
                    item(key = "cast-active-appletv") {
                        CastRemoteConsoleCard(
                            statusDotColor = if (tvSession.playing) Accent else Warn,
                            statusText = "APPLE TV · ${tvSession.device.name}",
                            modeBadge = if (tvSession.mediaKind == "music") "Music Player" else "LAN Direct",
                            modeBadgeColor = Accent,
                            title = tvSession.title.ifBlank { tvSession.device.name },
                            errorText = tvSession.error,
                            positionMs = tvSession.positionMs,
                            durationMs = tvSession.durationMs,
                            playing = tvSession.playing,
                            skipSeconds = 15,
                            onSeekMs = { targetMs -> model.controlLanTv("seek", positionMs = targetMs) },
                            onSkipBack = { model.controlLanTv("skip", deltaMs = -15_000L) },
                            onTogglePlay = { model.controlLanTv("togglePlay") },
                            onSkipForward = { model.controlLanTv("skip", deltaMs = 15_000L) },
                            onStop = { model.controlLanTv("stop") },
                        )
                    }
                }

                // Active Chromecast Remote Console
                if (ccStatus.active) {
                    val devName = ccStatus.device?.name?.ifBlank { "Chromecast" } ?: "Chromecast"
                    val ccTitle = ccStatus.title.ifBlank { devName }
                    val ccCurMs = (ccStatus.currentTime.coerceAtLeast(0.0) * 1000.0).toLong()
                    val ccDurMs = (ccStatus.duration.coerceAtLeast(0.0) * 1000.0).toLong()
                    val ccPlaying = ccStatus.playerState.equals("PLAYING", ignoreCase = true) ||
                        ccStatus.playerState.equals("BUFFERING", ignoreCase = true)
                    val isBuffering = ccStatus.playerState.equals("BUFFERING", ignoreCase = true)
                    item(key = "cast-active-chromecast") {
                        CastRemoteConsoleCard(
                            statusDotColor = if (ccPlaying) Accent else Warn,
                            statusText = "CASTING · $devName",
                            modeBadge = when {
                                isBuffering -> "Buffering…"
                                ccStatus.passthrough -> "Direct to TV"
                                else -> "Relayed"
                            },
                            modeBadgeColor = if (isBuffering) Warn else Accent,
                            title = ccTitle,
                            errorText = null,
                            positionMs = ccCurMs,
                            durationMs = ccDurMs,
                            playing = ccPlaying,
                            skipSeconds = 15,
                            onSeekMs = { targetMs ->
                                model.controlChromecast("seek", targetMs.toDouble() / 1000.0)
                            },
                            onSkipBack = {
                                model.controlChromecast("seek", (ccStatus.currentTime - 15.0).coerceAtLeast(0.0))
                            },
                            onTogglePlay = {
                                model.controlChromecast(if (ccPlaying) "pause" else "play")
                            },
                            onSkipForward = {
                                val target = ccStatus.currentTime + 15.0
                                model.controlChromecast(
                                    "seek",
                                    if (ccStatus.duration > 0.0) target.coerceAtMost(ccStatus.duration) else target,
                                )
                            },
                            onStop = { model.stopChromecast() },
                        )
                    }
                }

                // 01 · CHROMECAST & GOOGLE CAST
                item(key = "cast-sec-cc") {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        EngravedSectionHeader(
                            index = "01",
                            title = "Chromecast & Google Cast",
                            statusText = if (ccDevices.isNotEmpty()) "${ccDevices.size} FOUND" else null,
                            statusColor = Accent,
                            trailing = {
                                Box(
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .background(CardElevated)
                                        .border(0.75.dp, GlassBorder, PillShape)
                                        .clickable(enabled = !ccScanning) { model.discoverChromecasts(force = true) }
                                        .padding(horizontal = 12.dp, vertical = 5.dp),
                                ) {
                                    Text(
                                        text = if (ccScanning) "Scanning…" else "Scan",
                                        color = if (ccScanning) Dim else Ink,
                                        fontSize = 11.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                }
                            },
                        )

                        if (ccBusy) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(CardShape)
                                    .background(CardElevated)
                                    .border(0.75.dp, Accent.copy(alpha = 0.35f), CardShape)
                                    .padding(horizontal = 14.dp, vertical = 12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                LinearProgressIndicator(
                                    modifier = Modifier.fillMaxWidth().height(2.5.dp).clip(PillShape),
                                    color = Accent,
                                    trackColor = Line,
                                )
                                Text(
                                    text = ccStatusText ?: "Connecting…",
                                    color = Ink,
                                    fontSize = 12.5.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        ccError?.let { errText ->
                            Text(
                                text = errText,
                                color = Danger,
                                fontSize = 12.5.sp,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(ControlShape)
                                    .background(Danger.copy(alpha = 0.12f))
                                    .padding(horizontal = 12.dp, vertical = 9.dp),
                            )
                        }

                        if (ccDevices.isEmpty()) {
                            Text(
                                text = if (ccScanning) "Searching local Wi-Fi for Chromecasts…" else "No Chromecast devices found on this Wi-Fi yet.",
                                color = Dim,
                                fontSize = 13.sp,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(CardShape)
                                    .background(CardBg)
                                    .border(0.75.dp, GlassBorder, CardShape)
                                    .padding(horizontal = 14.dp, vertical = 14.dp),
                            )
                        }
                    }
                }

                if (ccDevices.isNotEmpty()) {
                    items(ccDevices, key = { "cc-${it.id}" }) { dev ->
                        val isPlayingHere = ccStatus.active &&
                            (ccStatus.device?.id == dev.id || ccStatus.device?.host == dev.host)
                        val subtitle = buildString {
                            append(dev.model.ifBlank { "Chromecast" })
                            if (dev.profile.isStrictLegacy) {
                                append(" · ${dev.profile.maxHeight}p H.264/AAC")
                            } else if (dev.profile.maxHeight > 0) {
                                append(" · ${dev.profile.maxHeight}p")
                            }
                        }
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(if (isPlayingHere) CardElevated else CardBg)
                                .border(
                                    width = 0.75.dp,
                                    color = if (isPlayingHere) Accent.copy(alpha = 0.55f) else GlassBorder,
                                    shape = CardShape,
                                )
                                .clickable(enabled = !ccBusy) { model.castToChromecast(dev) }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(40.dp)
                                    .clip(RoundedCornerShape(11.dp))
                                    .background(if (isPlayingHere) Accent.copy(alpha = 0.16f) else CardElevated),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    CastIcon,
                                    contentDescription = null,
                                    tint = if (isPlayingHere) Accent else Ink,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = dev.name,
                                    color = Ink,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = if (ccBusy) (ccStatusText ?: "Starting…") else subtitle,
                                    color = if (isPlayingHere) Accent else Dim,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (isPlayingHere) {
                                CastStatusChip(label = "ACTIVE", color = Accent)
                            } else {
                                Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }

                // 02 · PEARTUBE TV RECEIVERS
                val totalPearTubeTvs = cast.receivers.size + lanTvDevices.size
                item(key = "cast-sec-pt") {
                    EngravedSectionHeader(
                        index = "02",
                        title = "PearTube TVs",
                        statusText = if (totalPearTubeTvs > 0) "$totalPearTubeTvs NEARBY" else null,
                        statusColor = Accent,
                    )
                }

                if (totalPearTubeTvs == 0) {
                    item(key = "cast-pt-empty") {
                        Text(
                            text = "No PearTube TV receivers found on this network yet.",
                            color = Dim,
                            fontSize = 13.sp,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardBg)
                                .border(0.75.dp, GlassBorder, CardShape)
                                .padding(horizontal = 14.dp, vertical = 14.dp),
                        )
                    }
                } else {
                    if (lanTvDevices.isNotEmpty()) {
                        items(lanTvDevices, key = { "appletv-${it.id}" }) { tv ->
                            val isPlayingHere = lanTvSession?.active == true && lanTvSession?.device?.id == tv.id
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(CardShape)
                                    .background(if (isPlayingHere) CardElevated else CardBg)
                                    .border(
                                        width = 0.75.dp,
                                        color = if (isPlayingHere) Accent.copy(alpha = 0.55f) else GlassBorder,
                                        shape = CardShape,
                                    )
                                    .clickable(enabled = !ccBusy) { model.castToLanTv(tv) }
                                    .padding(horizontal = 14.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(40.dp)
                                        .clip(RoundedCornerShape(11.dp))
                                        .background(if (isPlayingHere) Accent.copy(alpha = 0.16f) else CardElevated),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        CastIcon,
                                        contentDescription = null,
                                        tint = if (isPlayingHere) Accent else Ink,
                                        modifier = Modifier.size(20.dp),
                                    )
                                }
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        text = tv.name,
                                        color = Ink,
                                        fontSize = 15.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = if (isPlayingHere) "Playing on Apple TV" else "Apple TV · PearTube",
                                        color = if (isPlayingHere) Accent else Dim,
                                        fontSize = 12.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (isPlayingHere) {
                                    CastStatusChip(label = "ACTIVE", color = Accent)
                                } else {
                                    Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
                                }
                            }
                        }
                    }
                    items(cast.receivers, key = { it.id }) { receiver ->
                        val isPlayingHere = session?.receiverId == receiver.id
                        val statusText = when {
                            !receiver.current -> "Needs an update"
                            isPlayingHere -> "Playing"
                            !receiver.paired && receiver.auth != "open" -> "Needs pair code"
                            else -> "Ready"
                        }
                        val statusColor = when (statusText) {
                            "Playing" -> Accent
                            "Needs an update" -> Danger
                            "Needs pair code" -> Warn
                            else -> Accent
                        }
                        val canSelect = receiver.current && (receiver.paired || receiver.auth == "open")
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(if (isPlayingHere) CardElevated else CardBg)
                                .border(
                                    width = 0.75.dp,
                                    color = if (isPlayingHere) Accent.copy(alpha = 0.55f) else GlassBorder,
                                    shape = CardShape,
                                )
                                .clickable(enabled = canSelect) { model.selectCastReceiver(receiver) }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(40.dp)
                                    .clip(RoundedCornerShape(11.dp))
                                    .background(if (isPlayingHere) Accent.copy(alpha = 0.16f) else CardElevated),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    TvIcon,
                                    contentDescription = null,
                                    tint = if (isPlayingHere) Accent else Ink,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = receiver.name,
                                    color = Ink,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = statusText,
                                    color = if (statusText == "Ready") Dim else statusColor,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (receiver.paired) {
                                Box(
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .background(CardElevated)
                                        .border(0.75.dp, GlassBorder, PillShape)
                                        .clickable { forgetTarget = receiver }
                                        .padding(horizontal = 11.dp, vertical = 6.dp),
                                ) {
                                    Text(
                                        text = "Forget",
                                        color = Dim,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                }
                            } else if (canSelect) {
                                Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }

                // 03 · PAIR A PEARTUBE TV
                item(key = "cast-pair-section") {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        EngravedSectionHeader(index = "03", title = "Pair a TV")
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardBg)
                                .border(0.75.dp, GlassBorder, CardShape)
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Text("Enter the 6-character code shown on your TV", color = Dim, fontSize = 12.5.sp)
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                OutlinedTextField(
                                    value = pairCode,
                                    onValueChange = { pairCode = it.uppercase().take(12) },
                                    singleLine = true,
                                    placeholder = { Text("K7M2QX", fontSize = 14.sp, fontFamily = FontFamily.Monospace) },
                                    keyboardOptions = KeyboardOptions(
                                        capitalization = KeyboardCapitalization.Characters,
                                        autoCorrectEnabled = false,
                                        imeAction = ImeAction.Done,
                                    ),
                                    keyboardActions = KeyboardActions(onDone = {
                                        if (pairCode.isNotBlank()) {
                                            model.pairCastByCodeAuto(pairCode)
                                            pairCode = ""
                                        }
                                    }),
                                    shape = ControlShape,
                                    colors = fieldColors(),
                                    modifier = Modifier.weight(1f),
                                )
                                PrimaryLightButton(
                                    text = "Pair",
                                    enabled = pairCode.isNotBlank(),
                                    onClick = {
                                        model.pairCastByCodeAuto(pairCode)
                                        pairCode = ""
                                    },
                                )
                            }
                            QuietActionButton(
                                text = "Scan TV QR code",
                                icon = QrCodeScannerIcon,
                                onClick = { scanner = true },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
            }
        }
    }

    forgetTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { forgetTarget = null },
            containerColor = CardElevated,
            title = { Text("Forget ${target.name}?", color = Ink) },
            text = { Text("Pairing again needs the code on the TV.", color = Dim) },
            confirmButton = {
                TextButton(onClick = {
                    model.removeCastReceiver(target.id)
                    forgetTarget = null
                }) {
                    Text("Forget", color = Danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { forgetTarget = null }) {
                    Text("Cancel", color = Ink)
                }
            },
        )
    }

    if (discardPrompt) {
        AlertDialog(
            onDismissRequest = { discardPrompt = false },
            containerColor = CardElevated,
            title = { Text("Discard what you typed?", color = Ink) },
            confirmButton = {
                TextButton(onClick = {
                    discardPrompt = false
                    pairCode = ""
                    model.cancelCast()
                }) {
                    Text("Discard", color = Danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { discardPrompt = false }) {
                    Text("Keep editing", color = Ink)
                }
            },
        )
    }
}

@Composable
private fun CastRemoteConsoleCard(
    statusDotColor: Color,
    statusText: String,
    modeBadge: String?,
    modeBadgeColor: Color,
    title: String,
    errorText: String?,
    positionMs: Long,
    durationMs: Long,
    playing: Boolean,
    skipSeconds: Int,
    onSeekMs: (Long) -> Unit,
    onSkipBack: () -> Unit,
    onTogglePlay: () -> Unit,
    onSkipForward: () -> Unit,
    onStop: () -> Unit,
    footer: (@Composable () -> Unit)? = null,
) {
    val haptics = LocalHapticFeedback.current
    var scrubbing by remember { mutableStateOf(false) }
    var scrubFraction by remember { mutableFloatStateOf(0f) }
    val liveFraction = if (durationMs > 0L) {
        (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
    } else {
        0f
    }
    val displayFraction = if (scrubbing) scrubFraction else liveFraction
    val displayPosMs = if (scrubbing && durationMs > 0L) (scrubFraction * durationMs).toLong() else positionMs

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(CardElevated)
            .border(0.75.dp, statusDotColor.copy(alpha = 0.35f), RoundedCornerShape(18.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Row 1: Single-line telemetry + compact Stop pill (never wraps vertically)
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(statusDotColor),
                )
                Text(
                    text = statusText.uppercase(),
                    color = statusDotColor,
                    fontSize = 10.5.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 0.7.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Box(
                modifier = Modifier
                    .clip(PillShape)
                    .background(Danger.copy(alpha = 0.14f))
                    .border(0.75.dp, Danger.copy(alpha = 0.35f), PillShape)
                    .clickable {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        onStop()
                    }
                    .padding(horizontal = 12.dp, vertical = 5.dp),
            ) {
                Text(
                    text = "Stop",
                    color = Danger,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }

        // Row 2: Title + clean single-line status badge on its own dedicated line
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = title,
                color = Ink,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.2).sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (!modeBadge.isNullOrBlank()) {
                CastStatusChip(label = modeBadge, color = modeBadgeColor)
            }
        }

        errorText?.let {
            Text(
                text = it,
                color = Danger,
                fontSize = 12.5.sp,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(ControlShape)
                    .background(Danger.copy(alpha = 0.12f))
                    .padding(horizontal = 10.dp, vertical = 7.dp),
            )
        }

        // Row 3: Slim precision optical scrubber + monospace timestamps
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            CastScrubBar(
                fraction = displayFraction,
                enabled = durationMs > 0L,
                scrubbing = scrubbing,
                onScrubStart = { f ->
                    scrubbing = true
                    scrubFraction = f
                },
                onScrubChange = { f -> scrubFraction = f },
                onScrubEnd = { f ->
                    scrubbing = false
                    if (durationMs > 0L) onSeekMs((f * durationMs).toLong().coerceIn(0L, durationMs))
                },
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = clock(displayPosMs),
                    color = if (scrubbing) Ink else Dim,
                    fontSize = 11.5.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                )
                Text(
                    text = if (durationMs > 0L) clock(durationMs) else "LIVE",
                    color = if (durationMs > 0L) Dim else Accent,
                    fontSize = 11.5.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = if (durationMs > 0L) FontWeight.Medium else FontWeight.Bold,
                    maxLines = 1,
                )
            }
        }

        // Row 4: Tactile Transport Deck (-15s | Pearl Play/Pause | +15s)
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .height(44.dp)
                    .clip(PillShape)
                    .background(CardBg)
                    .border(0.75.dp, GlassBorder, PillShape)
                    .clickable {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onSkipBack()
                    }
                    .padding(horizontal = 18.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "-${skipSeconds}s",
                    color = Ink,
                    fontSize = 13.5.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false,
                )
            }

            Spacer(Modifier.width(20.dp))

            Box(
                modifier = Modifier
                    .size(56.dp)
                    .clip(CircleShape)
                    .background(Pearl)
                    .clickable {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        onTogglePlay()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = if (playing) PauseIcon else PlayIcon,
                    contentDescription = if (playing) "Pause" else "Play",
                    tint = PearlInk,
                    modifier = Modifier.size(26.dp),
                )
            }

            Spacer(Modifier.width(20.dp))

            Box(
                modifier = Modifier
                    .height(44.dp)
                    .clip(PillShape)
                    .background(CardBg)
                    .border(0.75.dp, GlassBorder, PillShape)
                    .clickable {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onSkipForward()
                    }
                    .padding(horizontal = 18.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "+${skipSeconds}s",
                    color = Ink,
                    fontSize = 13.5.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }

        footer?.invoke()
    }
}

@Composable
private fun CastScrubBar(
    fraction: Float,
    enabled: Boolean,
    scrubbing: Boolean,
    onScrubStart: (Float) -> Unit,
    onScrubChange: (Float) -> Unit,
    onScrubEnd: (Float) -> Unit,
) {
    var widthPx by remember { mutableIntStateOf(1) }
    val density = LocalDensity.current
    val thumbSize = if (scrubbing) 16.dp else 12.dp
    val trackHeight = if (scrubbing) 6.dp else 4.dp
    val clamped = fraction.coerceIn(0f, 1f)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(28.dp)
            .onSizeChanged { if (it.width > 0) widthPx = it.width }
            .then(
                if (enabled) {
                    Modifier
                        .pointerInput(Unit) {
                            detectTapGestures { offset ->
                                val f = (offset.x / widthPx.coerceAtLeast(1)).coerceIn(0f, 1f)
                                onScrubStart(f)
                                onScrubEnd(f)
                            }
                        }
                        .pointerInput(Unit) {
                            var latest = clamped
                            detectHorizontalDragGestures(
                                onDragStart = { offset ->
                                    latest = (offset.x / widthPx.coerceAtLeast(1)).coerceIn(0f, 1f)
                                    onScrubStart(latest)
                                },
                                onHorizontalDrag = { change, _ ->
                                    change.consume()
                                    latest = (change.position.x / widthPx.coerceAtLeast(1)).coerceIn(0f, 1f)
                                    onScrubChange(latest)
                                },
                                onDragEnd = { onScrubEnd(latest) },
                                onDragCancel = { onScrubEnd(latest) },
                            )
                        }
                } else {
                    Modifier
                },
            ),
        contentAlignment = Alignment.CenterStart,
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(trackHeight)
                .clip(PillShape)
                .background(Line),
        )
        Box(
            modifier = Modifier
                .fillMaxWidth(clamped.coerceAtLeast(if (enabled) 0.005f else 0f))
                .height(trackHeight)
                .clip(PillShape)
                .background(if (scrubbing) Pearl else BrandHover),
        )
        if (enabled) {
            val thumbPx = with(density) { thumbSize.toPx() }
            val maxOffset = (widthPx - thumbPx).coerceAtLeast(0f)
            Box(
                modifier = Modifier
                    .offset { IntOffset((maxOffset * clamped).roundToInt(), 0) }
                    .size(thumbSize)
                    .clip(CircleShape)
                    .background(Pearl),
            )
        }
    }
}

@Composable
private fun CastStatusChip(label: String, color: Color) {
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(color.copy(alpha = 0.14f))
            .border(0.75.dp, color.copy(alpha = 0.36f), PillShape)
            .padding(horizontal = 9.dp, vertical = 3.dp),
    ) {
        Text(
            text = label,
            color = color,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun CastSecondaryPill(
    label: String,
    tint: Color,
    background: Color,
    border: Color,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    Box(
        modifier = modifier
            .height(38.dp)
            .clip(PillShape)
            .background(background)
            .border(0.75.dp, border, PillShape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = tint,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
fun CastRemoteBar(model: AppModel) {
    val cast by model.cast.collectAsState()
    val castReconnecting by model.castReconnecting.collectAsState()
    val lastCastSession by model.lastCastSession.collectAsState()
    val ccStatus by model.chromecastStatus.collectAsState()
    val density = LocalDensity.current
    val upThresholdPx = remember(density) { with(density) { 40.dp.toPx() } }

    if (cast.session == null && ccStatus.active) {
        val devName = ccStatus.device?.name?.ifBlank { "Chromecast" } ?: "Chromecast"
        val title = ccStatus.title.ifBlank { devName }
        val curMs = (ccStatus.currentTime.coerceAtLeast(0.0) * 1000.0).toLong()
        val durMs = (ccStatus.duration.coerceAtLeast(0.0) * 1000.0).toLong()
        val ratio = if (durMs > 0L) (curMs.toFloat() / durMs.toFloat()).coerceIn(0f, 1f) else 0f
        val playing = ccStatus.playerState.equals("PLAYING", ignoreCase = true) ||
            ccStatus.playerState.equals("BUFFERING", ignoreCase = true)
        val stateWord = when (ccStatus.playerState.uppercase()) {
            "PLAYING" -> "Playing"
            "PAUSED" -> "Paused"
            "BUFFERING" -> "Buffering…"
            else -> "Connected"
        }
        val timeText = if (durMs > 0L) "${clock(curMs)} / ${clock(durMs)}" else clock(curMs)
        Column(
            Modifier
                .fillMaxWidth()
                .background(CardBg)
                .clickable { model.openCastSheet() },
        ) {
            if (durMs > 0L) {
                LinearProgressIndicator(
                    progress = { ratio },
                    modifier = Modifier.fillMaxWidth().height(2.dp),
                    color = BrandHover,
                    trackColor = Line,
                )
            } else {
                HorizontalDivider(thickness = 0.5.dp, color = Line)
            }
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(start = 14.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(if (playing) Accent else Warn),
                )
                Icon(
                    CastIcon,
                    null,
                    tint = Accent,
                    modifier = Modifier.padding(start = 8.dp).size(18.dp),
                )
                Column(Modifier.weight(1f).padding(horizontal = 10.dp), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = title,
                            color = Ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (ccStatus.passthrough) {
                            Text(
                                text = "Direct",
                                color = Accent,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                softWrap = false,
                                modifier = Modifier
                                    .clip(PillShape)
                                    .background(Accent.copy(alpha = 0.14f))
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    }
                    Text(
                        text = "$devName · $stateWord · $timeText",
                        color = Dim,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                CinemaIcon(
                    icon = if (playing) PauseIcon else PlayIcon,
                    description = if (playing) "Pause" else "Play",
                    tint = Pearl,
                ) {
                    model.controlChromecast(if (playing) "pause" else "play")
                }
                CinemaIcon(
                    icon = CloseIcon,
                    description = "Stop casting",
                    tint = Dim,
                ) {
                    model.stopChromecast()
                }
            }
        }
        return
    }

    val reconnecting = cast.session == null && castReconnecting
    val session = cast.session ?: lastCastSession.takeIf { reconnecting } ?: return
    val state = session.state
    val title = state.entry?.title?.ifBlank { session.receiverName } ?: session.receiverName
    Column(
        Modifier
            .fillMaxWidth()
            .background(CardBg)
            .pointerInput(upThresholdPx) {
                var dragUp = 0f
                var opened = false
                detectVerticalDragGestures(
                    onDragStart = {
                        dragUp = 0f
                        opened = false
                    },
                    onDragEnd = { dragUp = 0f },
                    onDragCancel = { dragUp = 0f },
                    onVerticalDrag = { change, dragAmount ->
                        if (!opened && dragAmount < 0f) {
                            dragUp += -dragAmount
                            if (dragUp >= upThresholdPx) {
                                opened = true
                                change.consume()
                                model.openCastSheet()
                            }
                        }
                    },
                )
            }
            .clickable { model.openCastSheet() },
    ) {
        HorizontalDivider(thickness = 0.5.dp, color = Line)
        Row(
            Modifier
                .fillMaxWidth()
                .padding(start = 14.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(TvIcon, null, tint = if (reconnecting) Warn else Accent, modifier = Modifier.size(20.dp))
            Column(Modifier.weight(1f).padding(horizontal = 12.dp), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = title,
                    color = Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = when {
                        reconnecting -> "Reconnecting to ${session.receiverName}…"
                        state.playing -> "Casting to ${session.receiverName}"
                        else -> "Paused on ${session.receiverName}"
                    },
                    color = if (reconnecting) Warn else Accent,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            CinemaIcon(
                icon = if (state.playing) PauseIcon else PlayIcon,
                description = if (state.playing) "Pause" else "Play",
                tint = Pearl,
            ) {
                model.sendCastControl(JSONObject().put("action", "togglePlay"))
            }
            CinemaIcon(
                icon = CloseIcon,
                description = "Stop casting",
                tint = Dim,
            ) {
                model.stopCasting()
            }
        }
    }
}
