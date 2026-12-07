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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.ui.graphics.vector.ImageVector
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
import com.peartube.app.LanTvCastSession
import com.peartube.app.LanTvRemoteLogic
import com.peartube.shared.clock
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.util.Locale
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
    val lanTvPreviews by model.lanTvPreviews.collectAsState()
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

                val lanMatchesCast = LanTvRemoteLogic.isSameTv(session, lanTvSession)

                // Active PearTube TV Remote Console (only shown when LAN remote is NOT already showing this same TV)
                if (session != null && !lanMatchesCast) {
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

                // Connected PearTube TV Remote Console (unified with active P2P cast session when on the same TV)
                lanTvSession?.let { tvSession ->
                    val linkedCastMode = if (lanMatchesCast) {
                        if (reconnecting) "Reconnecting" else "P2P Direct"
                    } else {
                        null
                    }
                    item(key = "cast-active-tv-remote") {
                        TvRemoteConsoleCard(
                            session = tvSession,
                            modeBadge = linkedCastMode,
                            showCastHandoffActions = lanMatchesCast,
                            onPlayOnPhone = {
                                model.disconnectLanTv()
                                model.switchCastToPhone()
                            },
                            onLeavePlaying = {
                                model.disconnectLanTv()
                                model.detachCasting()
                            },
                            onCommand = { action, posMs, deltaMs, value, query, stream ->
                                if (action == "stop" && lanMatchesCast) {
                                    model.stopCasting()
                                }
                                model.controlLanTv(
                                    action = action,
                                    positionMs = posMs,
                                    deltaMs = deltaMs,
                                    value = value,
                                    query = query,
                                    stream = stream,
                                )
                            },
                            onDisconnect = {
                                model.disconnectLanTv()
                                if (lanMatchesCast) {
                                    model.detachCasting()
                                }
                            },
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
                val standaloneLanTvs = LanTvRemoteLogic.unmatchedLanDevices(cast.receivers, lanTvDevices)
                val totalPearTubeTvs = cast.receivers.size + standaloneLanTvs.size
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
                    if (standaloneLanTvs.isNotEmpty()) {
                        items(standaloneLanTvs, key = { "lantv-${it.id}" }) { tv ->
                            val isConnected = lanTvSession?.device?.id == tv.id
                            val preview = if (isConnected) lanTvSession else lanTvPreviews[tv.id]
                            val hasPlaying = preview?.hasMedia == true
                            val subtitleText = when {
                                hasPlaying && !preview?.title.isNullOrBlank() ->
                                    "${if (preview?.playing == true) "Playing" else "Paused"} · ${preview?.title}"
                                isConnected -> "Remote connected · ${tv.platformLabel}"
                                else -> "${tv.platformLabel} · PearTube"
                            }
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(CardShape)
                                    .background(if (isConnected || hasPlaying) CardElevated else CardBg)
                                    .border(
                                        width = 0.75.dp,
                                        color = if (isConnected || hasPlaying) Accent.copy(alpha = 0.55f) else GlassBorder,
                                        shape = CardShape,
                                    )
                                    .clickable(enabled = !ccBusy) {
                                        if (pending != null) {
                                            model.castToLanTv(tv)
                                        } else {
                                            model.connectToLanTv(tv)
                                        }
                                    }
                                    .padding(horizontal = 14.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(40.dp)
                                        .clip(RoundedCornerShape(11.dp))
                                        .background(if (isConnected || hasPlaying) Accent.copy(alpha = 0.16f) else CardElevated),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        TvIcon,
                                        contentDescription = null,
                                        tint = if (isConnected || hasPlaying) Accent else Ink,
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
                                        text = subtitleText,
                                        color = if (isConnected || hasPlaying) Accent else Dim,
                                        fontSize = 12.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                Box(
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .background(if (isConnected) Accent.copy(alpha = 0.16f) else CardElevated)
                                        .border(
                                            0.75.dp,
                                            if (isConnected) Accent.copy(alpha = 0.45f) else GlassBorder,
                                            PillShape,
                                        )
                                        .clickable { model.connectToLanTv(tv) }
                                        .padding(horizontal = 11.dp, vertical = 6.dp),
                                ) {
                                    Text(
                                        text = if (isConnected) "Active" else "Remote",
                                        color = if (isConnected) Accent else Ink,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                }
                            }
                        }
                    }
                    items(cast.receivers, key = { it.id }) { receiver ->
                        val lanMatch = remember(receiver, lanTvDevices) {
                            LanTvRemoteLogic.findMatchingLanDevice(receiver, lanTvDevices)
                        }
                        val isRemoteConnected = lanMatch != null && lanTvSession?.device?.id == lanMatch.id
                        val lanPreview = if (isRemoteConnected) lanTvSession else lanMatch?.let { lanTvPreviews[it.id] }
                        val isPlayingHere = session?.receiverId == receiver.id || lanPreview?.hasMedia == true
                        val statusText = when {
                            !receiver.current -> "Needs an update"
                            lanPreview?.hasMedia == true && lanPreview.title.isNotBlank() ->
                                "${if (lanPreview.playing) "Playing" else "Paused"} · ${lanPreview.title}"
                            session?.receiverId == receiver.id -> "Playing"
                            isRemoteConnected -> "Remote connected"
                            !receiver.paired && receiver.auth != "open" -> "Needs pair code"
                            else -> "Ready"
                        }
                        val statusColor = when {
                            statusText == "Needs an update" -> Danger
                            statusText == "Needs pair code" -> Warn
                            isPlayingHere || isRemoteConnected -> Accent
                            else -> Accent
                        }
                        val canSelect = receiver.current && (receiver.paired || receiver.auth == "open")
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(if (isPlayingHere || isRemoteConnected) CardElevated else CardBg)
                                .border(
                                    width = 0.75.dp,
                                    color = if (isPlayingHere || isRemoteConnected) Accent.copy(alpha = 0.55f) else GlassBorder,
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
                                    .background(if (isPlayingHere || isRemoteConnected) Accent.copy(alpha = 0.16f) else CardElevated),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    TvIcon,
                                    contentDescription = null,
                                    tint = if (isPlayingHere || isRemoteConnected) Accent else Ink,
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
                            if (lanMatch != null) {
                                Box(
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .background(if (isRemoteConnected) Accent.copy(alpha = 0.16f) else CardElevated)
                                        .border(
                                            0.75.dp,
                                            if (isRemoteConnected) Accent.copy(alpha = 0.45f) else GlassBorder,
                                            PillShape,
                                        )
                                        .clickable { model.connectToLanTv(lanMatch) }
                                        .padding(horizontal = 11.dp, vertical = 6.dp),
                                ) {
                                    Text(
                                        text = if (isRemoteConnected) "Active" else "Remote",
                                        color = if (isRemoteConnected) Accent else Ink,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                }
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
                            } else if (canSelect && lanMatch == null) {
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
            .heightIn(min = 38.dp)
            .clip(PillShape)
            .background(background)
            .border(0.75.dp, border, PillShape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 4.dp),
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
private fun TvRemoteConsoleCard(
    session: LanTvCastSession,
    modeBadge: String? = null,
    showCastHandoffActions: Boolean = false,
    onPlayOnPhone: () -> Unit = {},
    onLeavePlaying: () -> Unit = {},
    onCommand: (
        action: String,
        positionMs: Long?,
        deltaMs: Long?,
        value: String?,
        query: String?,
        stream: Int?,
    ) -> Unit,
    onDisconnect: () -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    var tvSearchQuery by remember(session.device.id) { mutableStateOf("") }
    var scrubMs by remember(session.title) { mutableStateOf<Long?>(null) }

    val displayPosMs = scrubMs ?: session.positionMs
    val tabs = session.tabs.ifEmpty { listOf("home", "library", "discover", "search", "providers", "account") }
    val audioTracks = remember(session.tracks) { session.tracks.filter { it.kind.equals("audio", ignoreCase = true) } }
    val subtitleTracks = remember(session.tracks) { session.tracks.filter { it.kind.equals("subtitle", ignoreCase = true) } }

    fun fireNav(action: String) {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        onCommand(action, null, null, null, null, null)
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardElevated)
            .border(0.75.dp, Accent.copy(alpha = 0.45f), CardShape)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Header: TV name + platform badge + Disconnect
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(if (session.hasMedia && !session.playing) Warn else Accent),
            )
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = session.device.name,
                    color = Accent,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = listOfNotNull(
                        session.device.platformLabel,
                        session.currentTab.replaceFirstChar { it.titlecase(Locale.ROOT) },
                        modeBadge,
                    ).joinToString(" · "),
                    color = Dim,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Box(
                modifier = Modifier
                    .clip(PillShape)
                    .background(CardBg)
                    .border(0.75.dp, GlassBorder, PillShape)
                    .clickable(onClick = onDisconnect)
                    .padding(horizontal = 10.dp, vertical = 5.dp),
            ) {
                Text(
                    text = "Disconnect",
                    color = Dim,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }

        // Now Playing media control module (when anything is playing on the TV)
        if (session.hasMedia) {
            val isMusic = session.mediaKind.equals("music", ignoreCase = true)
            val subtitleLine = listOf(session.artist, session.album, session.subtitle)
                .firstOrNull { it.isNotBlank() }
                .orEmpty()
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(CardBg)
                    .border(0.75.dp, GlassBorder, RoundedCornerShape(12.dp))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = if (isMusic) MusicNoteIcon else TvIcon,
                        contentDescription = null,
                        tint = Accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                        Text(
                            text = session.title.ifBlank { session.device.name },
                            color = Ink,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (subtitleLine.isNotBlank()) {
                            Text(
                                text = subtitleLine,
                                color = Dim,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    CastStatusChip(
                        label = when {
                            session.buffering -> "Buffering"
                            isMusic -> "Music"
                            else -> "Video"
                        },
                        color = if (session.buffering) Warn else Accent,
                    )
                }

                if (!session.error.isNullOrBlank()) {
                    Text(text = session.error, color = Danger, fontSize = 12.sp)
                }

                // Timeline scrub bar
                if (session.durationMs > 0L) {
                    val fraction = (displayPosMs.toFloat() / session.durationMs.toFloat()).coerceIn(0f, 1f)
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        CastScrubBar(
                            fraction = fraction,
                            enabled = true,
                            scrubbing = scrubMs != null,
                            onScrubStart = { frac ->
                                scrubMs = (frac.coerceIn(0f, 1f) * session.durationMs).toLong()
                            },
                            onScrubChange = { frac ->
                                scrubMs = (frac.coerceIn(0f, 1f) * session.durationMs).toLong()
                            },
                            onScrubEnd = { frac ->
                                val targetMs = (frac.coerceIn(0f, 1f) * session.durationMs).toLong()
                                scrubMs = null
                                onCommand("seek", targetMs, null, null, null, null)
                            },
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = clock(displayPosMs),
                                color = Dim,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                            )
                            Text(
                                text = clock(session.durationMs),
                                color = Dim,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                            )
                        }
                    }
                }

                // Transport buttons
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceEvenly,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (isMusic && session.hasPrevTrack) {
                        TvRemoteRoundButton(
                            icon = SkipPreviousIcon,
                            contentDescription = "Previous track",
                            sizeDp = 42,
                            onClick = { fireNav("prevTrack") },
                        )
                    } else {
                        TvRemoteTextPillButton(
                            label = "-10s",
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onCommand("skip", null, -10_000L, null, null, null)
                            },
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(52.dp)
                            .clip(CircleShape)
                            .background(Pearl)
                            .clickable { fireNav("togglePlay") },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (session.playing) PauseIcon else PlayIcon,
                            contentDescription = if (session.playing) "Pause" else "Play",
                            tint = PearlInk,
                            modifier = Modifier.size(26.dp),
                        )
                    }
                    if (isMusic && session.hasNextTrack) {
                        TvRemoteRoundButton(
                            icon = SkipNextIcon,
                            contentDescription = "Next track",
                            sizeDp = 42,
                            onClick = { fireNav("nextTrack") },
                        )
                    } else {
                        TvRemoteTextPillButton(
                            label = "+10s",
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onCommand("skip", null, 10_000L, null, null, null)
                            },
                        )
                    }
                    TvRemoteRoundButton(
                        icon = StopPreviewIcon,
                        contentDescription = "Stop playback",
                        sizeDp = 42,
                        tint = Danger,
                        onClick = { fireNav("stop") },
                    )
                }

                // Context-specific extras: Music expand/minimize or Video audio/subtitle selectors
                if (isMusic) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CastSecondaryPill(
                            label = if (session.expanded) "Minimize TV Player" else "Open Full TV Player",
                            tint = Pearl,
                            background = Pearl.copy(alpha = 0.12f),
                            border = Pearl.copy(alpha = 0.28f),
                            modifier = Modifier.weight(1f),
                            onClick = { fireNav(if (session.expanded) "minimizeMusic" else "expandMusic") },
                        )
                    }
                } else if (audioTracks.size > 1 || subtitleTracks.isNotEmpty()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (audioTracks.size > 1) {
                            val curIdx = audioTracks.indexOfFirst { it.stream == session.audioTrack }
                            val curAudio = audioTracks.getOrNull(curIdx)
                            val nextAudio = audioTracks[(curIdx + 1) % audioTracks.size]
                            TvRemoteChipButton(
                                icon = AudioIcon,
                                label = "Audio: ${curAudio?.displayLabel ?: "Auto"}",
                                active = true,
                                onClick = {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onCommand("selectAudio", null, null, null, null, nextAudio.stream)
                                },
                            )
                        }
                        if (subtitleTracks.isNotEmpty()) {
                            val curSubIdx = subtitleTracks.indexOfFirst { it.stream == session.subtitleTrack }
                            val curSubLabel = subtitleTracks.getOrNull(curSubIdx)?.displayLabel ?: "Off"
                            val nextStream = if (curSubIdx < 0) {
                                subtitleTracks.first().stream
                            } else if (curSubIdx + 1 < subtitleTracks.size) {
                                subtitleTracks[curSubIdx + 1].stream
                            } else {
                                -1
                            }
                            TvRemoteChipButton(
                                icon = SubtitlesIcon,
                                label = "Subs: $curSubLabel",
                                active = session.subtitleTrack >= 0,
                                onClick = {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onCommand("selectSubtitle", null, null, null, null, nextStream)
                                },
                            )
                        }
                    }
                }

                if (showCastHandoffActions) {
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
                            onClick = onPlayOnPhone,
                        )
                        CastSecondaryPill(
                            label = "Leave playing",
                            tint = Dim,
                            background = CardElevated,
                            border = GlassBorder,
                            modifier = Modifier.weight(1f),
                            onClick = onLeavePlaying,
                        )
                    }
                }
            }
        }

        // Tactile circular D-pad navigator
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 2.dp),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(184.dp)
                    .clip(CircleShape)
                    .background(CardBg)
                    .border(1.dp, GlassBorder, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                TvRemoteDpadButton(
                    icon = ChevronUpIcon,
                    contentDescription = "Up",
                    modifier = Modifier.align(Alignment.TopCenter).padding(top = 8.dp),
                    onClick = { fireNav("up") },
                )
                TvRemoteDpadButton(
                    icon = ExpandIcon,
                    contentDescription = "Down",
                    modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp),
                    onClick = { fireNav("down") },
                )
                TvRemoteDpadButton(
                    icon = ChevronLeftIcon,
                    contentDescription = "Left",
                    modifier = Modifier.align(Alignment.CenterStart).padding(start = 8.dp),
                    onClick = { fireNav("left") },
                )
                TvRemoteDpadButton(
                    icon = ChevronRightIcon,
                    contentDescription = "Right",
                    modifier = Modifier.align(Alignment.CenterEnd).padding(end = 8.dp),
                    onClick = { fireNav("right") },
                )
                Box(
                    modifier = Modifier
                        .size(64.dp)
                        .clip(CircleShape)
                        .background(CardElevated)
                        .border(1.dp, Accent.copy(alpha = 0.55f), CircleShape)
                        .clickable { fireNav("select") },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "OK",
                        color = Ink,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 0.6.sp,
                    )
                }
            }
        }

        // Back / Home / Volume controls row
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceEvenly,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TvRemoteActionButton(
                icon = BackIcon,
                label = "Back",
                onClick = { fireNav("back") },
            )
            TvRemoteActionButton(
                icon = HomeIcon,
                label = "Home",
                onClick = { fireNav("home") },
            )
            if (session.supportsVolume) {
                TvRemoteActionButton(
                    icon = VolumeDownIcon,
                    label = "Vol -",
                    onClick = { fireNav("volumeDown") },
                )
                TvRemoteActionButton(
                    icon = VolumeOffIcon,
                    label = if (session.muted) "Unmute" else "Mute",
                    active = session.muted,
                    onClick = { fireNav("mute") },
                )
                TvRemoteActionButton(
                    icon = VolumeUpIcon,
                    label = "Vol +",
                    onClick = { fireNav("volumeUp") },
                )
            }
        }

        // Quick TV App Tab Bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for (tab in tabs) {
                val active = tab.equals(session.currentTab, ignoreCase = true)
                val label = tab.replaceFirstChar { it.titlecase(Locale.ROOT) }
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(if (active) Accent.copy(alpha = 0.18f) else CardBg)
                        .border(
                            0.75.dp,
                            if (active) Accent.copy(alpha = 0.55f) else GlassBorder,
                            PillShape,
                        )
                        .clickable {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCommand("tab", null, null, tab, null, null)
                        }
                        .padding(horizontal = 12.dp, vertical = 7.dp),
                ) {
                    Text(
                        text = label,
                        color = if (active) Accent else Ink,
                        fontSize = 12.sp,
                        fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
        }

        // Phone keyboard Search-on-TV field
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedTextField(
                value = tvSearchQuery,
                onValueChange = { tvSearchQuery = it },
                placeholder = { Text("Search on TV…", color = Dim, fontSize = 13.sp) },
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(
                    onSearch = {
                        val q = tvSearchQuery.trim()
                        if (q.isNotEmpty()) {
                            onCommand("search", null, null, null, q, null)
                        }
                    },
                ),
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(12.dp),
            )
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (tvSearchQuery.isNotBlank()) Pearl else CardBg)
                    .border(0.75.dp, GlassBorder, RoundedCornerShape(12.dp))
                    .clickable(enabled = tvSearchQuery.isNotBlank()) {
                        val q = tvSearchQuery.trim()
                        if (q.isNotEmpty()) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCommand("search", null, null, null, q, null)
                        }
                    }
                    .padding(horizontal = 14.dp, vertical = 14.dp),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = SearchIcon,
                    contentDescription = "Search on TV",
                    tint = if (tvSearchQuery.isNotBlank()) PearlInk else Dim,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
    }
}

@Composable
private fun TvRemoteDpadButton(
    icon: ImageVector,
    contentDescription: String,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    Box(
        modifier = modifier
            .size(46.dp)
            .clip(CircleShape)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = Ink,
            modifier = Modifier.size(26.dp),
        )
    }
}

@Composable
private fun TvRemoteRoundButton(
    icon: ImageVector,
    contentDescription: String,
    sizeDp: Int = 42,
    tint: Color = Ink,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(sizeDp.dp)
            .clip(CircleShape)
            .background(CardElevated)
            .border(0.75.dp, GlassBorder, CircleShape)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = tint,
            modifier = Modifier.size(20.dp),
        )
    }
}

@Composable
private fun TvRemoteTextPillButton(
    label: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(CardElevated)
            .border(0.75.dp, GlassBorder, PillShape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = Ink,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun TvRemoteChipButton(
    icon: ImageVector,
    label: String,
    active: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .clip(PillShape)
            .background(if (active) Accent.copy(alpha = 0.14f) else CardElevated)
            .border(0.75.dp, if (active) Accent.copy(alpha = 0.45f) else GlassBorder, PillShape)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Icon(icon, null, tint = if (active) Accent else Dim, modifier = Modifier.size(14.dp))
        Text(
            text = label,
            color = if (active) Accent else Ink,
            fontSize = 11.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun TvRemoteActionButton(
    icon: ImageVector,
    label: String,
    active: Boolean = false,
    onClick: () -> Unit,
) {
    Column(
        modifier = Modifier
            .clip(RoundedCornerShape(12.dp))
            .background(if (active) Accent.copy(alpha = 0.16f) else CardBg)
            .border(0.75.dp, if (active) Accent.copy(alpha = 0.45f) else GlassBorder, RoundedCornerShape(12.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = label,
            tint = if (active) Accent else Ink,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = label,
            color = if (active) Accent else Dim,
            fontSize = 10.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
fun CastRemoteBar(model: AppModel) {
    val cast by model.cast.collectAsState()
    val castReconnecting by model.castReconnecting.collectAsState()
    val lastCastSession by model.lastCastSession.collectAsState()
    val ccStatus by model.chromecastStatus.collectAsState()
    val lanTvSession by model.lanTvSession.collectAsState()
    val density = LocalDensity.current
    val upThresholdPx = remember(density) { with(density) { 40.dp.toPx() } }

    val activeLan = lanTvSession
    if (cast.session == null && !ccStatus.active && activeLan != null) {
        val hasMedia = activeLan.hasMedia
        val ratio = if (activeLan.durationMs > 0L) {
            (activeLan.positionMs.toFloat() / activeLan.durationMs.toFloat()).coerceIn(0f, 1f)
        } else {
            0f
        }
        val title = if (hasMedia && activeLan.title.isNotBlank()) activeLan.title else activeLan.device.name
        val subtitle = when {
            hasMedia && activeLan.playing -> "Playing on ${activeLan.device.name} · Tap for Remote"
            hasMedia -> "Paused on ${activeLan.device.name} · Tap for Remote"
            else -> "TV Remote connected · ${activeLan.device.platformLabel}"
        }
        Column(
            Modifier
                .fillMaxWidth()
                .background(CardBg)
                .clickable { model.openCastSheet() },
        ) {
            if (hasMedia && activeLan.durationMs > 0L) {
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
                Icon(TvIcon, null, tint = Accent, modifier = Modifier.size(20.dp))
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
                        text = subtitle,
                        color = Accent,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (hasMedia) {
                    CinemaIcon(
                        icon = if (activeLan.playing) PauseIcon else PlayIcon,
                        description = if (activeLan.playing) "Pause" else "Play",
                        tint = Pearl,
                    ) {
                        model.controlLanTv("togglePlay")
                    }
                }
                CinemaIcon(
                    icon = CloseIcon,
                    description = "Disconnect remote",
                    tint = Dim,
                ) {
                    model.disconnectLanTv()
                }
            }
        }
        return
    }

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
