package com.peartube.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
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
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.CastReceiver
import com.peartube.shared.clock
import kotlinx.coroutines.delay
import org.json.JSONObject

/**
 * TVs dialog (replaces old Cast page): active TV remote + Stop, paired/nearby TVs with actionable
 * states (Ready, Playing, Needs its code, Needs an update), Forget confirmation, and Pair a TV.
 * Never shows a TV's network address.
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
    var scanner by remember { mutableStateOf(false) }
    var pairCode by remember { mutableStateOf("") }
    var forgetTarget by remember { mutableStateOf<CastReceiver?>(null) }
    var discardPrompt by remember { mutableStateOf(false) }
    var scrub by remember { mutableStateOf<Float?>(null) }
    var ccScrub by remember { mutableStateOf<Float?>(null) }

    LaunchedEffect(Unit) {
        model.discoverChromecasts(force = false)
        while (true) {
            model.refreshCast()
            model.refreshChromecastStatus()
            delay(3_000)
        }
    }

    fun requestClose() {
        if (pairCode.isNotBlank()) discardPrompt = true else model.cancelCast()
    }

    ModalBottomSheet(
        onDismissRequest = ::requestClose,
        containerColor = CardBg,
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
                contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                item {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = pending?.let { "Play on a TV" } ?: "TVs",
                            color = Ink,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f),
                        )
                        CinemaIcon(CloseIcon, "Close TVs", Ink) { requestClose() }
                    }
                    pending?.let {
                        Text(
                            text = it.title,
                            color = Dim,
                            fontSize = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }
                }

                if (pending != null) {
                    item {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardElevated)
                                .clickable { model.playPendingOnThisPhone() }
                                .padding(horizontal = 16.dp, vertical = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(PlayIcon, null, tint = Ink, modifier = Modifier.size(22.dp))
                            Text("This phone", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                            Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
                        }
                    }
                }

                if (session != null) {
                    val state = session.state
                    val duration = state.durationMs ?: 0L
                    val title = state.entry?.title?.ifBlank { session.receiverName } ?: session.receiverName
                    item {
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardElevated)
                                .padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        text = if (reconnecting) "Reconnecting to ${session.receiverName}…" else "Playing on ${session.receiverName}",
                                        color = if (reconnecting) Warn else Accent,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    Text(title, color = Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                TextButton(onClick = { model.stopCasting() }) {
                                    Text("Stop", color = Danger, fontWeight = FontWeight.SemiBold)
                                }
                            }
                            state.error?.let { Text(it, color = Danger, fontSize = 13.sp) }
                            Slider(
                                value = scrub ?: state.positionMs.toFloat(),
                                onValueChange = { scrub = it },
                                valueRange = 0f..duration.coerceAtLeast(1L).toFloat(),
                                enabled = duration > 0,
                                colors = SliderDefaults.colors(
                                    thumbColor = Brand,
                                    activeTrackColor = Brand,
                                    inactiveTrackColor = Line,
                                ),
                                onValueChangeFinished = {
                                    scrub?.let { model.sendCastControl(JSONObject().put("action", "seek").put("positionMs", it.toLong())) }
                                    scrub = null
                                },
                            )
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text(clock(scrub?.toLong() ?: state.positionMs), color = Dim, fontSize = 12.sp)
                                Text(clock(duration), color = Dim, fontSize = 12.sp)
                            }
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceEvenly,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                TextButton(onClick = { model.sendCastControl(JSONObject().put("action", "skip").put("deltaMs", -10_000)) }) {
                                    Text("-10 s", color = Ink)
                                }
                                CinemaIcon(
                                    icon = if (state.playing) PauseIcon else PlayIcon,
                                    description = if (state.playing) "Pause" else "Play",
                                    tint = Ink,
                                ) {
                                    model.sendCastControl(JSONObject().put("action", "togglePlay"))
                                }
                                TextButton(onClick = { model.sendCastControl(JSONObject().put("action", "skip").put("deltaMs", 10_000)) }) {
                                    Text("+10 s", color = Ink)
                                }
                            }
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                TextButton(onClick = { model.switchCastToPhone() }) {
                                    Text("Play on this phone", color = Brand)
                                }
                                TextButton(onClick = { model.detachCasting() }) {
                                    Text("Leave playing", color = Dim)
                                }
                            }
                        }
                    }
                }

                if (ccStatus.active) {
                    val devName = ccStatus.device?.name?.ifBlank { "Chromecast" } ?: "Chromecast"
                    val ccTitle = ccStatus.title.ifBlank { devName }
                    val ccCurMs = (ccStatus.currentTime.coerceAtLeast(0.0) * 1000.0).toLong()
                    val ccDurMs = (ccStatus.duration.coerceAtLeast(0.0) * 1000.0).toLong()
                    val ccPlaying = ccStatus.playerState.equals("PLAYING", ignoreCase = true) ||
                        ccStatus.playerState.equals("BUFFERING", ignoreCase = true)
                    item {
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardElevated)
                                .padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Box(
                                            Modifier
                                                .size(8.dp)
                                                .clip(CircleShape)
                                                .background(if (ccPlaying) Accent else Warn),
                                        )
                                        Text(
                                            text = "Casting to $devName",
                                            color = Accent,
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.Medium,
                                        )
                                        if (ccStatus.passthrough) {
                                            Text(
                                                text = "Direct to TV",
                                                color = Accent,
                                                fontSize = 11.sp,
                                                fontWeight = FontWeight.Medium,
                                                modifier = Modifier
                                                    .clip(RoundedCornerShape(99.dp))
                                                    .background(Accent.copy(alpha = 0.14f))
                                                    .border(1.dp, Accent.copy(alpha = 0.36f), RoundedCornerShape(99.dp))
                                                    .padding(horizontal = 8.dp, vertical = 2.dp),
                                            )
                                        }
                                    }
                                    Text(
                                        ccTitle,
                                        color = Ink,
                                        fontSize = 16.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                TextButton(onClick = { model.stopChromecast() }) {
                                    Text("Stop", color = Danger, fontWeight = FontWeight.SemiBold)
                                }
                            }
                            Slider(
                                value = ccScrub ?: ccCurMs.toFloat(),
                                onValueChange = { ccScrub = it },
                                valueRange = 0f..ccDurMs.coerceAtLeast(1L).toFloat(),
                                enabled = ccDurMs > 0L,
                                colors = SliderDefaults.colors(
                                    thumbColor = Brand,
                                    activeTrackColor = Brand,
                                    inactiveTrackColor = Line,
                                ),
                                onValueChangeFinished = {
                                    ccScrub?.let { model.controlChromecast("seek", it.toDouble() / 1000.0) }
                                    ccScrub = null
                                },
                            )
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text(clock(ccScrub?.toLong() ?: ccCurMs), color = Dim, fontSize = 12.sp)
                                Text(if (ccDurMs > 0L) clock(ccDurMs) else "Live", color = Dim, fontSize = 12.sp)
                            }
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceEvenly,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                TextButton(onClick = {
                                    model.controlChromecast("seek", (ccStatus.currentTime - 15.0).coerceAtLeast(0.0))
                                }) {
                                    Text("-15 s", color = Ink)
                                }
                                CinemaIcon(
                                    icon = if (ccPlaying) PauseIcon else PlayIcon,
                                    description = if (ccPlaying) "Pause" else "Play",
                                    tint = Ink,
                                ) {
                                    model.controlChromecast(if (ccPlaying) "pause" else "play")
                                }
                                TextButton(onClick = {
                                    val target = ccStatus.currentTime + 15.0
                                    model.controlChromecast(
                                        "seek",
                                        if (ccStatus.duration > 0.0) target.coerceAtMost(ccStatus.duration) else target,
                                    )
                                }) {
                                    Text("+15 s", color = Ink)
                                }
                            }
                        }
                    }
                }

                item {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            "Chromecast & Google Cast TVs",
                            color = Dim,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        TextButton(
                            onClick = { model.discoverChromecasts(force = true) },
                            enabled = !ccScanning,
                        ) {
                            Text(if (ccScanning) "Scanning…" else "Scan", color = Ink, fontSize = 13.sp)
                        }
                    }
                    if (ccBusy) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            LinearProgressIndicator(
                                modifier = Modifier.fillMaxWidth().height(2.5.dp),
                                color = Accent,
                                trackColor = Line,
                            )
                            Text(
                                text = ccStatusText ?: "Connecting…",
                                color = Dim,
                                fontSize = 12.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    ccError?.let { errText ->
                        Text(
                            errText,
                            color = Danger,
                            fontSize = 13.sp,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }
                }

                if (ccDevices.isEmpty()) {
                    item {
                        Text(
                            if (ccScanning) "Searching local network for Chromecasts…" else "No Chromecast devices found yet.",
                            color = Dim,
                            fontSize = 13.sp,
                        )
                    }
                } else {
                    items(ccDevices, key = { "cc-${it.id}" }) { dev ->
                        val isPlayingHere = ccStatus.active &&
                            (ccStatus.device?.id == dev.id || ccStatus.device?.host == dev.host)
                        val subtitle = buildString {
                            if (isPlayingHere) append("Casting · ")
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
                                .background(CardElevated)
                                .then(
                                    if (isPlayingHere) Modifier.border(0.75.dp, Accent.copy(alpha = 0.45f), CardShape) else Modifier,
                                )
                                .clickable(enabled = !ccBusy) { model.castToChromecast(dev) }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(CastIcon, null, tint = if (isPlayingHere) Accent else Ink, modifier = Modifier.size(22.dp))
                            Column(Modifier.weight(1f)) {
                                Text(
                                    dev.name,
                                    color = Ink,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    if (ccBusy) (ccStatusText ?: "Starting…") else subtitle,
                                    color = if (isPlayingHere) Accent else Dim,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
                        }
                    }
                }

                item { HorizontalDivider(color = Line) }

                if (cast.receivers.isEmpty()) {
                    item {
                        Text("No TVs found on this network yet.", color = Dim, fontSize = 14.sp)
                    }
                } else {
                    items(cast.receivers, key = { it.id }) { receiver ->
                        val isPlayingHere = session?.receiverId == receiver.id
                        val statusText = when {
                            !receiver.current -> "Needs an update"
                            isPlayingHere -> "Playing"
                            !receiver.paired && receiver.auth != "open" -> "Needs its code"
                            else -> "Ready"
                        }
                        val statusColor = when (statusText) {
                            "Playing" -> Accent
                            "Needs an update" -> Danger
                            "Needs its code" -> Warn
                            else -> Dim
                        }
                        val canSelect = receiver.current && (receiver.paired || receiver.auth == "open")
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardElevated)
                                .then(
                                    if (isPlayingHere) Modifier.border(0.75.dp, Accent.copy(alpha = 0.4f), CardShape) else Modifier,
                                )
                                .clickable(enabled = canSelect) { model.selectCastReceiver(receiver) }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(TvIcon, null, tint = if (isPlayingHere) Accent else Ink, modifier = Modifier.size(24.dp))
                            Column(Modifier.weight(1f)) {
                                Text(receiver.name, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(statusText, color = statusColor, fontSize = 12.sp)
                            }
                            if (receiver.paired) {
                                TextButton(onClick = { forgetTarget = receiver }) {
                                    Text("Forget", color = Dim, fontSize = 13.sp)
                                }
                            } else if (canSelect) {
                                Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }

                item { HorizontalDivider(color = Line) }

                item {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text("Pair a TV…", color = Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                        Text("Code on the TV", color = Dim, fontSize = 13.sp)
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            OutlinedTextField(
                                value = pairCode,
                                onValueChange = { pairCode = it.uppercase().take(12) },
                                singleLine = true,
                                placeholder = { Text("K7M2QX", fontSize = 14.sp) },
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
                    color = Brand,
                    trackColor = Line,
                )
            } else {
                HorizontalDivider(thickness = 0.5.dp, color = Line)
            }
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(start = 14.dp, end = 6.dp, top = 7.dp, bottom = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(if (playing) Accent else Warn),
                )
                Icon(
                    CastIcon,
                    null,
                    tint = Accent,
                    modifier = Modifier.padding(start = 8.dp).size(18.dp),
                )
                Column(Modifier.weight(1f).padding(horizontal = 10.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            title,
                            color = Ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (ccStatus.passthrough) {
                            Text(
                                "Direct",
                                color = Accent,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(99.dp))
                                    .background(Accent.copy(alpha = 0.14f))
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    }
                    Text(
                        text = "Casting to $devName · $stateWord · $timeText",
                        color = Dim,
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                CinemaIcon(
                    icon = if (playing) PauseIcon else PlayIcon,
                    description = if (playing) "Pause" else "Play",
                    tint = Ink,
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
                .padding(start = 14.dp, end = 6.dp, top = 7.dp, bottom = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(TvIcon, null, tint = if (reconnecting) Warn else Accent, modifier = Modifier.size(20.dp))
            Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                Text(title, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    text = when {
                        reconnecting -> "Reconnecting to ${session.receiverName}…"
                        state.playing -> "Casting to ${session.receiverName}"
                        else -> "Paused on ${session.receiverName}"
                    },
                    color = if (reconnecting) Warn else Accent,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            CinemaIcon(
                icon = if (state.playing) PauseIcon else PlayIcon,
                description = if (state.playing) "Pause" else "Play",
                tint = Ink,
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

