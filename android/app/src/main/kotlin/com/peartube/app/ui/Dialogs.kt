package com.peartube.app.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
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
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import kotlinx.coroutines.delay
import java.util.Locale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AcquireJob
import com.peartube.app.AppModel
import com.peartube.app.BottomCompanion
import com.peartube.app.DetectedMediaKind
import com.peartube.app.ShareImportMode
import com.peartube.app.classifyLinkAcquisition
import com.peartube.app.parsePeartubeAddUrl
import com.peartube.shared.QrCodeView
import com.peartube.shared.clock
import com.peartube.shared.formatBytes

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun UnderTheHoodSheet(
    model: AppModel,
    companion: BottomCompanion,
    onClose: () -> Unit,
    onOpenNetwork: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenAdd: () -> Unit = {
        onClose()
        model.openAddSheet()
    },
    onOpenTvs: () -> Unit = {
        onClose()
        model.openCastSheet()
    },
) {
    val status by model.status.collectAsState()
    val settings by model.settings.collectAsState()
    val networkHistory by model.networkHistory.collectAsState()
    val identity by model.identity.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val downloads by model.downloads.collectAsState()
    val copyText = rememberCopyText()

    var showQrFace by remember { mutableStateOf(false) }
    var copiedFlash by remember { mutableStateOf(false) }
    LaunchedEffect(copiedFlash) {
        if (copiedFlash) {
            delay(1400)
            copiedFlash = false
        }
    }

    val routes = status?.routes
    val lanPeers = routes?.lan?.peers ?: status?.lanPeers ?: 0L
    val dhtPeers = routes?.publicRoute?.peers ?: status?.peers ?: 0L
    val privatePeers = routes?.privateRoute?.peers ?: 0L
    val peers = routes?.totalPeers ?: (lanPeers + dhtPeers + privatePeers)
    val activeTransfers = acquireJobs.count { it.isActive } + downloads.size
    val downBps = status?.downBps ?: 0L
    val upBps = status?.upBps ?: 0L
    val rttMs = status?.rtt ?: 0L
    val ratio = status?.reciprocity?.ratio ?: 0.0
    val activeCast = companion as? BottomCompanion.Cast
    val channel = status?.channel.orEmpty()
    val passUri = identity?.accessUri.orEmpty()
    val savedCache = status?.cachedBytes ?: 0L
    val cacheMax = status?.cacheMaxBytes ?: 0L
    val cacheFraction = if (cacheMax > 0L) (savedCache.toFloat() / cacheMax.toFloat()).coerceIn(0f, 1f) else 0f
    val statusBadgeText = when {
        settings.privateRouting -> "2-HOP"
        peers > 0L -> "ONLINE"
        else -> "DISCOVERING"
    }
    val statusBadgeColor = when {
        settings.privateRouting -> Warn
        peers > 0L -> Accent
        else -> Warn
    }

    ModalBottomSheet(
        onDismissRequest = onClose,
        containerColor = Bg,
        scrimColor = Bg.copy(alpha = 0.82f),
        dragHandle = null,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        modifier = Modifier.statusBarsPadding(),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                .padding(horizontal = 16.dp)
                .padding(top = 14.dp, bottom = 22.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // 1. INSTRUMENT HEADER STRIP (flush on OLED Bg with 0.5dp structural hairline)
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    PearlOrb(size = 24.dp)
                    Text(
                        text = "PEARTUBE NODE",
                        color = Ink,
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 1.4.sp,
                    )
                    Row(
                        modifier = Modifier
                            .clip(PillShape)
                            .background(statusBadgeColor.copy(alpha = 0.14f))
                            .padding(horizontal = 8.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(5.dp)
                                .clip(CircleShape)
                                .background(statusBadgeColor),
                        )
                        Text(
                            text = statusBadgeText,
                            color = statusBadgeColor,
                            fontSize = 10.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 0.6.sp,
                        )
                    }
                    Spacer(Modifier.weight(1f))
                    if (rttMs > 0L) {
                        Text(
                            text = "${rttMs}ms",
                            color = Dim,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            style = TabularNumStyle,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(32.dp)
                            .clip(CircleShape)
                            .background(CardBg)
                            .tactilePress(onClick = onClose),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(CloseIcon, "Close PearTube Node", tint = Ink, modifier = Modifier.size(16.dp))
                    }
                }
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
            }

            // 2. ASYMMETRIC TELEMETRY FACEPLATE (tap anywhere to open 3D Network & Swarm Globe)
            val panelShape = RoundedCornerShape(18.dp)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .cardSurface(panelShape)
                    .tactilePress(onClick = onOpenNetwork),
            ) {
                // Top Split 54% / 46%: Hero Peer Numeral + 3-Channel Route LEDs | Real 18-Bar Oscilloscope
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(
                        modifier = Modifier.weight(1.05f),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.Bottom,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                        ) {
                            Text(
                                text = peers.toString(),
                                color = if (peers > 0L) Accent else Ink,
                                fontSize = 38.sp,
                                lineHeight = 38.sp,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = (-1.2).sp,
                                style = TabularNumStyle,
                            )
                            Text(
                                text = "PEERS",
                                color = Dim,
                                fontSize = 10.5.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = 1.0.sp,
                                modifier = Modifier.padding(bottom = 5.dp),
                            )
                        }
                        // 3-Channel Route LED Matrix (real LAN / DHT / 2-HOP counts)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RouteLedBadge("LAN", lanPeers, if (lanPeers > 0L) Accent else Line)
                            RouteLedBadge("DHT", dhtPeers, if (dhtPeers > 0L) BrandHover else Line)
                            RouteLedBadge("2H", privatePeers, if (privatePeers > 0L || settings.privateRouting) Warn else Line)
                        }
                    }

                    Box(Modifier.width(0.5.dp).height(70.dp).background(ListDivider))

                    Column(
                        modifier = Modifier.weight(0.95f),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        SwarmMeterBars(
                            downSamples = networkHistory.down,
                            upSamples = networkHistory.up,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(54.dp),
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "↓ ${if (downBps > 0L) "${formatBytes(downBps)}/s" else "0 B/s"}",
                                color = if (downBps > 0L) BrandHover else Dim,
                                fontSize = 10.sp,
                                fontFamily = FontFamily.Monospace,
                                style = TabularNumStyle,
                                maxLines = 1,
                            )
                            Text(
                                text = "↑ ${if (upBps > 0L) "${formatBytes(upBps)}/s" else "0 B/s"}",
                                color = if (upBps > 0L) Accent else Dim,
                                fontSize = 10.sp,
                                fontFamily = FontFamily.Monospace,
                                style = TabularNumStyle,
                                maxLines = 1,
                            )
                        }
                    }
                }

                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)

                // Bottom Meter Rail: 16-Segment Cache Fuel Gauge | Ratio or Active Transfers + 3D Globe cue
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(
                        modifier = Modifier.weight(1.25f),
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "CACHE",
                                color = Dim,
                                fontSize = 10.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = 0.8.sp,
                            )
                            Text(
                                text = "${if (savedCache > 0L) formatBytes(savedCache) else "0 B"} / ${if (cacheMax > 0L) formatBytes(cacheMax) else "∞"}",
                                color = Ink,
                                fontSize = 10.5.sp,
                                fontFamily = FontFamily.Monospace,
                                style = TabularNumStyle,
                            )
                        }
                        DiscreteLedBar(
                            fraction = cacheFraction,
                            segments = 16,
                            activeColor = BrandHover,
                            warnColor = Warn,
                            trackColor = CardBg,
                            barHeight = 5.dp,
                        )
                    }

                    Box(Modifier.width(0.5.dp).height(26.dp).background(ListDivider))

                    Column(
                        modifier = Modifier.weight(0.75f),
                        horizontalAlignment = Alignment.End,
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = if (activeTransfers > 0) "↓ $activeTransfers ACTIVE" else "RATIO ${"%.2f".format(Locale.ROOT, ratio)}×",
                            color = if (activeTransfers > 0) BrandHover else Ink,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                            style = TabularNumStyle,
                            maxLines = 1,
                        )
                        Text(
                            text = "3D GLOBE ›",
                            color = Dim,
                            fontSize = 10.sp,
                            fontFamily = FontFamily.Monospace,
                            letterSpacing = 0.6.sp,
                        )
                    }
                }
            }

            // 3. COLLECTIBLE CRYPTOGRAPHIC CHANNEL PASS (Flighty Passport / flips in place to QR Stub)
            val prettyKey = remember(channel) {
                if (channel.length >= 16) {
                    "${channel.substring(0, 4)} · ${channel.substring(4, 8)} · ${channel.substring(8, 12)} · ${channel.substring(12, 16)}"
                } else {
                    channel.ifBlank { "INITIALIZING KEY…" }
                }
            }
            AnimatedContent(
                targetState = showQrFace,
                transitionSpec = {
                    (fadeIn(tween(170)) + scaleIn(initialScale = 0.96f, animationSpec = tween(190))) togetherWith
                        fadeOut(tween(120))
                },
                label = "channelPassFlip",
            ) { isQr ->
                if (!isQr) {
                    // FRONT FACE: Metallic Keycard with Viewfinder Sigil + Tap-to-Copy Fingerprint
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .cardSurface(panelShape),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = channel.isNotBlank()) {
                                    copyText("peartube://channel/$channel")
                                    copiedFlash = true
                                }
                                .padding(16.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            Box(modifier = Modifier.size(56.dp), contentAlignment = Alignment.Center) {
                                ChannelKeySigil(hexKey = channel, modifier = Modifier.size(48.dp))
                                // Precision viewfinder registration ticks
                                Canvas(modifier = Modifier.fillMaxSize()) {
                                    val tick = 7.dp.toPx()
                                    val sw = 1.25.dp.toPx()
                                    val c = Pearl.copy(alpha = 0.45f)
                                    // Top-left
                                    drawLine(c, Offset(0f, 0f), Offset(tick, 0f), sw)
                                    drawLine(c, Offset(0f, 0f), Offset(0f, tick), sw)
                                    // Top-right
                                    drawLine(c, Offset(size.width, 0f), Offset(size.width - tick, 0f), sw)
                                    drawLine(c, Offset(size.width, 0f), Offset(size.width, tick), sw)
                                    // Bottom-left
                                    drawLine(c, Offset(0f, size.height), Offset(tick, size.height), sw)
                                    drawLine(c, Offset(0f, size.height), Offset(0f, size.height - tick), sw)
                                    // Bottom-right
                                    drawLine(c, Offset(size.width, size.height), Offset(size.width - tick, size.height), sw)
                                    drawLine(c, Offset(size.width, size.height), Offset(size.width, size.height - tick), sw)
                                }
                            }
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    text = "PERSONAL CHANNEL · ${if (status?.writable == true) "OWNER" else "NODE"}",
                                    color = Dim,
                                    fontSize = 10.sp,
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.Bold,
                                    letterSpacing = 1.0.sp,
                                )
                                Text(
                                    text = if (copiedFlash) "CHANNEL LINK COPIED" else prettyKey.uppercase(Locale.ROOT),
                                    color = if (copiedFlash) Accent else Ink,
                                    fontSize = 13.sp,
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = if (channel.isNotBlank()) "Tap key to copy · Share QR to invite peers" else "Starting local corestore…",
                                    color = Dim,
                                    fontSize = 11.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        if (channel.isNotBlank() || passUri.isNotBlank()) {
                            HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                            Row(
                                modifier = Modifier.fillMaxWidth().height(44.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                if (channel.isNotBlank()) {
                                    Row(
                                        modifier = Modifier
                                            .weight(1f)
                                            .fillMaxSize()
                                            .clickable { showQrFace = true },
                                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Icon(QrCodeScannerIcon, null, tint = Pearl, modifier = Modifier.size(16.dp))
                                        Text("Show QR Pass", color = Pearl, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                                if (channel.isNotBlank() && passUri.isNotBlank()) {
                                    Box(Modifier.width(0.5.dp).height(24.dp).background(ListDivider))
                                }
                                if (passUri.isNotBlank()) {
                                    Row(
                                        modifier = Modifier
                                            .weight(1f)
                                            .fillMaxSize()
                                            .clickable {
                                                copyText(passUri)
                                                model.notice.value = "Subscriber pass copied"
                                            },
                                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Icon(ShareIcon, null, tint = Ink, modifier = Modifier.size(15.dp))
                                        Text("Copy Pass", color = Ink, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    // BACK FACE: High-contrast Pearl Boarding-Pass QR Stub (in-place flip, zero sheet jump)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .cardSurface(panelShape)
                            .padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(12.dp))
                                .background(Color.White)
                                .padding(8.dp),
                        ) {
                            QrCodeView("peartube://channel/$channel", Modifier.size(126.dp))
                        }
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = "CHANNEL PASS",
                                color = Dim,
                                fontSize = 10.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = 1.1.sp,
                            )
                            Text(
                                text = prettyKey.uppercase(Locale.ROOT),
                                color = Ink,
                                fontSize = 11.5.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 2,
                            )
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(PillShape)
                                    .background(Pearl)
                                    .tactilePress {
                                        copyText("peartube://channel/$channel")
                                        model.notice.value = "Channel link copied"
                                    }
                                    .padding(vertical = 8.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text("Copy Link", color = PearlInk, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                            }
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(PillShape)
                                    .background(CardBg)
                                    .tactilePress { showQrFace = false }
                                    .padding(vertical = 7.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text("Flip Back", color = Dim, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                            }
                        }
                    }
                }
            }

            // 4. CONTROL CENTER 4-COLUMN HARDWARE KEYCAP DECK
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                NodeKeycapTile(
                    icon = TvIcon,
                    label = "Cast",
                    sublabel = activeCast?.receiverName?.ifBlank { "Active" } ?: "TVs",
                    tint = if (activeCast != null) Accent else Ink,
                    ringColor = if (activeCast != null) Accent.copy(alpha = 0.45f) else null,
                    onClick = onOpenTvs,
                    modifier = Modifier.weight(1f),
                )
                NodeKeycapTile(
                    icon = if (activeTransfers > 0) DownloadIcon else AddIcon,
                    label = if (activeTransfers > 0) "Queue" else "Add",
                    sublabel = if (activeTransfers > 0) "$activeTransfers live" else "Link",
                    tint = if (activeTransfers > 0) BrandHover else Pearl,
                    ringColor = if (activeTransfers > 0) BrandHover.copy(alpha = 0.45f) else null,
                    onClick = onOpenAdd,
                    modifier = Modifier.weight(1f),
                )
                NodeKeycapTile(
                    icon = GlobeIcon,
                    label = if (settings.privateRouting) "2-Hop" else if (settings.lanDiscovery) "LAN" else "DHT",
                    sublabel = "Globe",
                    tint = if (settings.privateRouting) Warn else if (peers > 0L) Accent else Dim,
                    ringColor = if (settings.privateRouting) Warn.copy(alpha = 0.45f) else null,
                    onClick = onOpenNetwork,
                    modifier = Modifier.weight(1f),
                )
                NodeKeycapTile(
                    icon = SettingsIcon,
                    label = "Settings",
                    sublabel = "Patch Bay",
                    tint = Ink,
                    ringColor = null,
                    onClick = onOpenSettings,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun RouteLedBadge(
    label: String,
    count: Long,
    dotColor: Color,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            modifier = Modifier
                .size(5.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = "$label $count",
            color = if (count > 0L) Ink else Dim,
            fontSize = 10.5.sp,
            fontFamily = FontFamily.Monospace,
            style = TabularNumStyle,
            maxLines = 1,
        )
    }
}

/** Deterministic 5x5 symmetric geometric sigil derived directly from the channel key hex. */
@Composable
internal fun ChannelKeySigil(
    hexKey: String,
    modifier: Modifier = Modifier,
) {
    val cells = remember(hexKey) {
        val seed = hexKey.ifBlank { "peartube0000" }
        BooleanArray(15) { i ->
            val ch = seed[i % seed.length].code
            ((ch + i * 7) % 2) == 0
        }
    }
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(10.dp))
            .background(Bg)
            .padding(6.dp),
    ) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val cols = 5
            val rows = 5
            val gap = 2.dp.toPx()
            val cw = (size.width - gap * (cols - 1)) / cols
            val ch = (size.height - gap * (rows - 1)) / rows
            val corner = CornerRadius(1.5.dp.toPx(), 1.5.dp.toPx())
            for (r in 0 until rows) {
                for (c in 0 until cols) {
                    val mirrorC = if (c > 2) 4 - c else c
                    val active = cells[r * 3 + mirrorC]
                    val color = when {
                        active && mirrorC == 2 -> Pearl
                        active -> BrandHover
                        else -> CardBg
                    }
                    drawRoundRect(
                        color = color,
                        topLeft = Offset(c * (cw + gap), r * (ch + gap)),
                        size = Size(cw, ch),
                        cornerRadius = corner,
                    )
                }
            }
        }
    }
}

@Composable
private fun NodeKeycapTile(
    icon: ImageVector,
    label: String,
    sublabel: String,
    tint: Color,
    ringColor: Color?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier = modifier
            .cardSurface(shape)
            .then(
                if (ringColor != null) Modifier.border(0.75.dp, ringColor, shape)
                else Modifier,
            )
            .tactilePress(onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(icon, null, tint = tint, modifier = Modifier.size(19.dp))
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = label,
                color = Ink,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = sublabel,
                color = Dim,
                fontSize = 10.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun EntrySheetHandle() {
    Box(Modifier.padding(top = 12.dp).size(width = 40.dp, height = 5.dp).clip(PillShape).background(Line))
}

@Composable
internal fun EntrySheetHeader(title: String, closeLabel: String, onClose: () -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(
            title.uppercase(Locale.ROOT),
            modifier = Modifier.weight(1f),
            color = Dim,
            fontSize = 13.sp,
            letterSpacing = 1.sp,
            fontWeight = FontWeight.Bold,
        )
        CinemaIcon(CloseIcon, closeLabel, Ink, onClick = onClose)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddToLibrarySheet(
    model: AppModel,
    onClose: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val sheet by model.addSheet.collectAsState()
    val jobs by model.acquireJobs.collectAsState()
    val podcastFormat by model.podcastImportFormat.collectAsState()
    var scanner by remember { mutableStateOf(false) }
    var discardPrompt by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        model.refreshAcquireJobs()
    }

    val trimmed = sheet.rawInput.trim()
    val unwrappedHttp = parsePeartubeAddUrl(trimmed)
        ?: trimmed.takeIf { it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true) }
    val isWebUrl = unwrappedHttp != null

    fun requestClose() {
        if (sheet.rawInput.isNotBlank() && !sheet.submitting) {
            discardPrompt = true
        } else {
            onClose()
        }
    }

    fun submit() {
        if (trimmed.isEmpty()) return
        val targetUrl = unwrappedHttp
        if (targetUrl != null) {
            if (sheet.identified != null) {
                model.submitAcquireFromSheet()
            } else {
                model.identifyUrl(targetUrl)
            }
        } else {
            model.openUriOrKey(trimmed)
            model.closeAddSheet(clearInput = true)
        }
    }

    ModalBottomSheet(
        onDismissRequest = ::requestClose,
        containerColor = CardElevated,
        shape = RoundedCornerShape(26.dp),
        dragHandle = { EntrySheetHandle() },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        modifier = Modifier.statusBarsPadding().padding(horizontal = 10.dp).padding(bottom = 10.dp),
    ) {
        if (scanner) {
            QrScannerView(
                onScanned = {
                    scanner = false
                    if (it.startsWith("peartube:", true) || it.startsWith("http://", true) || it.startsWith("https://", true)) {
                        model.handleSharedText(it)
                        val isWebTarget = it.startsWith("http", true) || parsePeartubeAddUrl(it) != null
                        if (!isWebTarget || model.shareImportMode.value == ShareImportMode.Auto) {
                            model.closeAddSheet(clearInput = true)
                        }
                    } else {
                        model.pairCastByUriOrHost(it)
                        model.closeAddSheet(clearInput = true)
                    }
                },
                onClose = { scanner = false },
            )
        } else {
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .navigationBarsPadding()
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 18.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                EntrySheetHeader("Add a link", "Close", ::requestClose)
                OutlinedTextField(
                    value = sheet.rawInput,
                    onValueChange = model::updateAddInput,
                    singleLine = true,
                    label = { Text("Link", color = Ink) },
                    placeholder = { Text("https://", fontSize = 14.sp) },
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Uri,
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        imeAction = ImeAction.Done,
                    ),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                    shape = ControlShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text("YouTube, SoundCloud, Rumble, media URLs or peartube:// links", color = Dim, fontSize = 13.sp)
                HeroPrimaryButton(
                    shape = ControlShape,
                    text = when {
                        isWebUrl && sheet.identifying -> "Identifying…"
                        isWebUrl && sheet.identified == null -> "Identify"
                        isWebUrl && sheet.submitting -> "Saving…"
                        isWebUrl -> "Save to library"
                        else -> "Add"
                    },
                    onClick = ::submit,
                    enabled = trimmed.isNotBlank() && !sheet.identifying && !sheet.submitting,
                    modifier = Modifier.fillMaxWidth(),
                )
                QuietActionButton(
                    text = "Scan QR",
                    icon = QrCodeScannerIcon,
                    containerColor = CardBg,
                    onClick = { scanner = true },
                    modifier = Modifier.fillMaxWidth(),
                )

                if (sheet.identifying) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(CardShape)
                            .background(CardElevated)
                            .padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(
                            color = Brand,
                            strokeWidth = 2.dp,
                            modifier = Modifier.size(18.dp),
                        )
                        Text("Inspecting link with ubit…", color = Dim, fontSize = 13.sp)
                    }
                }

                sheet.identifyError?.let { errMsg ->
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(CardShape)
                            .background(Danger.copy(alpha = 0.12f))
                            .border(1.dp, Danger.copy(alpha = 0.45f), CardShape)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(errMsg, color = Ink, fontSize = 13.sp)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            QuietActionButton(
                                text = "Retry",
                                onClick = { if (unwrappedHttp != null) model.identifyUrl(unwrappedHttp) },
                            )
                        }
                    }
                }

                sheet.identified?.let { info ->
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(CardShape)
                            .background(CardElevated)
                            .padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            val badge = info.site.ifBlank { if (info.isPage) "Web page" else "Direct file" }
                            Box(
                                Modifier
                                    .clip(PillShape)
                                    .background(Brand.copy(alpha = 0.2f))
                                    .padding(horizontal = 10.dp, vertical = 3.dp),
                            ) {
                                Text(badge, color = BrandRing, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                            }
                            val detected = sheet.detectedKind
                                ?: classifyLinkAcquisition(unwrappedHttp ?: trimmed, info, podcastFormat).kind
                            val (kindBg, kindFg) = when (detected) {
                                DetectedMediaKind.Music -> Accent.copy(alpha = 0.16f) to Accent
                                DetectedMediaKind.Podcast -> Warn.copy(alpha = 0.16f) to Warn
                                DetectedMediaKind.Video -> CardBg to Ink
                            }
                            Box(
                                Modifier
                                    .clip(PillShape)
                                    .background(kindBg)
                                    .padding(horizontal = 9.dp, vertical = 3.dp),
                            ) {
                                Text(detected.label, color = kindFg, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                            }
                            val facts = buildList {
                                info.durationSec?.let { add(clock(it * 1000L)) }
                                if (info.resolution.isNotBlank()) add(info.resolution)
                                info.size?.let { add(formatBytes(it)) }
                            }.joinToString(" · ")
                            if (facts.isNotBlank()) {
                                Text(facts, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }

                        if (info.author.isNotBlank()) {
                            Text("By ${info.author}", color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }

                        info.match?.let { m ->
                            Text("Matched: ${m.title} (${m.id})", color = Accent, fontSize = 12.sp)
                        }

                        OutlinedTextField(
                            value = sheet.titleInput,
                            onValueChange = model::updateAddTitle,
                            singleLine = true,
                            label = { Text("Title") },
                            shape = ControlShape,
                            colors = fieldColors(),
                            modifier = Modifier.fillMaxWidth(),
                        )

                        OutlinedTextField(
                            value = sheet.artistInput,
                            onValueChange = model::updateAddArtist,
                            singleLine = true,
                            label = { Text("Artist or channel") },
                            shape = ControlShape,
                            colors = fieldColors(),
                            modifier = Modifier.fillMaxWidth(),
                        )

                        Row(
                            Modifier
                                .fillMaxWidth()
                                .toggleable(
                                    value = sheet.audioOnly,
                                    role = Role.Switch,
                                    onValueChange = model::updateAddAudioOnly,
                                )
                                .padding(vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text("Audio only", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                                Text(
                                    if (sheet.audioOnly) "Saves into Library → Music" else "Saves video into Library",
                                    color = Dim,
                                    fontSize = 12.sp,
                                )
                            }
                            Switch(
                                checked = sheet.audioOnly,
                                onCheckedChange = null,
                                colors = SwitchDefaults.colors(checkedTrackColor = Brand),
                            )
                        }

                        sheet.submitError?.let { err ->
                            Text(err, color = Danger, fontSize = 12.sp)
                        }

                        val directStreamUrl = unwrappedHttp.takeIf { sheet.audioOnly && !info.isPage }
                        if (directStreamUrl != null) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                HeroGlassButton(
                                    text = "Stream",
                                    icon = PlayIcon,
                                    shape = PillShape,
                                    onClick = {
                                        val streamTitle = sheet.titleInput.trim()
                                            .ifBlank { info.effectiveTitle }
                                            .ifBlank { "Audio stream" }
                                        val streamArtist = sheet.artistInput.trim()
                                            .ifBlank { info.effectiveArtist }
                                        model.streamExternalTrack(
                                            id = info.effectiveId.ifBlank { directStreamUrl },
                                            title = streamTitle,
                                            artist = streamArtist,
                                            streamUrl = directStreamUrl,
                                            sourceLabel = "Streaming · ubit",
                                            saveUrl = directStreamUrl,
                                            saveKind = "url",
                                        )
                                        model.closeAddSheet(clearInput = true)
                                    },
                                )
                                PrimaryLightButton(
                                    text = if (sheet.submitting) "Starting download…" else "Save to library",
                                    icon = DownloadIcon,
                                    enabled = !sheet.submitting,
                                    onClick = model::submitAcquireFromSheet,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        } else {
                            PrimaryLightButton(
                                text = if (sheet.submitting) "Starting download…" else "Save to library",
                                icon = DownloadIcon,
                                enabled = !sheet.submitting,
                                onClick = model::submitAcquireFromSheet,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }

                if (jobs.isNotEmpty()) {
                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Adding", color = Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                        val active = jobs.count { it.isActive }
                        if (active > 0) {
                            Text("$active running", color = BrandRing, fontSize = 12.sp)
                        }
                    }
                    jobs.forEach { job ->
                        if (job.isRecoveryNotice) {
                            Text(job.statusLabel(), color = Dim, fontSize = 13.sp)
                            return@forEach
                        }
                        AcquireJobCard(
                            job = job,
                            onAction = { model.cancelOrDismissJob(job.jobId) },
                            onRetry = if (job.canRetry) {
                                { model.retryJob(job.jobId) }
                            } else {
                                null
                            },
                        )
                    }
                }

                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(CardShape)
                        .background(CardElevated)
                        .clickable {
                            model.closeAddSheet(clearInput = true)
                            onOpenSettings()
                        }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text("Channel settings", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                        Text("Follow multiple channels or link an account", color = Dim, fontSize = 12.sp)
                    }
                    Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(20.dp))
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(onClick = { model.closeAddSheet(clearInput = true) }) {
                        Text("Close", color = Dim)
                    }
                }
            }
        }
    }

    if (discardPrompt) {
        AlertDialog(
            onDismissRequest = { discardPrompt = false },
            containerColor = CardElevated,
            title = { Text("Discard what you typed?", color = Ink) },
            confirmButton = {
                TextButton(onClick = { discardPrompt = false; model.closeAddSheet(clearInput = true) }) {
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
private fun AcquireJobCard(
    job: AcquireJob,
    onAction: () -> Unit,
    onRetry: (() -> Unit)? = null,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = job.title.ifBlank { job.id.ifBlank { "Item" } },
                    color = Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val statusColor = when {
                    job.isFailed -> Danger
                    job.isDone -> Accent
                    job.isActive -> BrandRing
                    else -> Dim
                }
                val meta = listOfNotNull(
                    job.plugin.takeIf { it.isNotBlank() }?.replaceFirstChar { it.uppercase() },
                    job.peer?.takeIf { it.isNotBlank() },
                    job.statusLabel(),
                ).joinToString(" · ")
                Text(meta, color = statusColor, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val note = job.note?.takeIf { it.isNotBlank() }
                if (note != null) {
                    Text(note, color = Dim, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }
            if (onRetry != null) {
                TextButton(onClick = onRetry) {
                    Text("Retry", color = BrandRing, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                }
            }
            TextButton(onClick = onAction) {
                Text(
                    text = if (job.isActive) "Cancel" else "Dismiss",
                    color = if (job.isActive) Danger else Dim,
                    fontSize = 13.sp,
                )
            }
        }
        if (job.isActive) {
            val frac = job.progressFraction
            if (frac != null) {
                LinearProgressIndicator(
                    progress = { frac },
                    color = Brand,
                    trackColor = Line,
                    modifier = Modifier.fillMaxWidth().height(3.dp),
                )
            } else {
                LinearProgressIndicator(
                    color = Brand,
                    trackColor = Line,
                    modifier = Modifier.fillMaxWidth().height(3.dp),
                )
            }
        }
    }
}
