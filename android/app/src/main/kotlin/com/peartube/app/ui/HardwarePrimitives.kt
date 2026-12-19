package com.peartube.app.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.DebridProviderType
import com.peartube.app.IndexerProviderType
import java.util.Locale

enum class NavbarStyle(
    val label: String,
    val shortLabel: String,
    val summary: String,
) {
    OpticalLoupe(
        label = "Optical Loupe",
        shortLabel = "Loupe",
        summary = "Single 68dp fused glass bar when playing + detached P2P utility puck + lifted thumb-scrub lens.",
    ),
    HiFiMonolith(
        label = "Hi-Fi Monolith",
        shortLabel = "Monolith",
        summary = "Bezel-concentric deck with touch-and-hold progress scrubbing groove + in-place utility tray morphing.",
    ),
    KineticPendulum(
        label = "Kinetic Pendulum",
        shortLabel = "Pendulum",
        summary = "Minimal 54dp corner anchor leaving 85% of the bottom edge open + two-stage thumb-arc sweep.",
    ),
}

object NavbarLabState {
    var style by mutableStateOf(NavbarStyle.OpticalLoupe)
    var pendulumOnRight by mutableStateOf(false)
}

internal val TabularNumStyle = TextStyle(fontFeatureSettings = "tnum")

/** True when the system's "Remove animations" is on (animator duration scale 0). */
@Composable
internal fun rememberReducedMotion(): Boolean {
    val context = LocalContext.current
    return remember(context) {
        runCatching {
            android.provider.Settings.Global.getFloat(
                context.contentResolver,
                android.provider.Settings.Global.ANIMATOR_DURATION_SCALE,
                1f,
            ) == 0f
        }.getOrDefault(false)
    }
}

/**
 * Tactile spring compression + haptic detent press modifier inspired by Opal & iOS Control Center.
 */
fun Modifier.tactilePress(
    enabled: Boolean = true,
    haptic: HapticFeedbackType = HapticFeedbackType.TextHandleMove,
    onClick: () -> Unit,
): Modifier = composed {
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val haptics = LocalHapticFeedback.current
    val scale by animateFloatAsState(
        targetValue = if (pressed && enabled) 0.965f else 1f,
        animationSpec = spring(dampingRatio = 0.65f, stiffness = 700f),
        label = "tactilePressScale",
    )
    this
        .graphicsLayer {
            scaleX = scale
            scaleY = scale
        }
        .clickable(
            interactionSource = interactionSource,
            indication = null,
            enabled = enabled,
            onClick = {
                haptics.performHapticFeedback(haptic)
                onClick()
            },
        )
}

/**
 * Teenage Engineering / Swiss instrument section rule directly on OLED black.
 */
@Composable
fun EngravedSectionHeader(
    index: String,
    title: String,
    statusText: String? = null,
    statusColor: Color = Dim,
    trailing: (@Composable () -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier.fillMaxWidth().padding(bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = "$index · ${title.uppercase(Locale.ROOT)}",
            color = Dim,
            fontSize = 11.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.Bold,
            letterSpacing = 1.1.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (statusText != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(5.dp)
                        .clip(CircleShape)
                        .background(statusColor),
                )
                Text(
                    text = statusText.uppercase(Locale.ROOT),
                    color = statusColor,
                    fontSize = 10.5.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.SemiBold,
                    letterSpacing = 0.6.sp,
                    maxLines = 1,
                )
            }
        }
        if (trailing != null) trailing()
    }
}

/**
 * Precision 42x24dp hardware rocker pill switch (replaces bulky stock Material switches).
 */
@Composable
fun HardwareSwitch(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    enabled: Boolean = true,
    activeTrackColor: Color = Brand,
    modifier: Modifier = Modifier,
) {
    val haptics = LocalHapticFeedback.current
    val trackColor by animateColorAsState(
        targetValue = when {
            !enabled -> CardElevated.copy(alpha = 0.45f)
            checked -> activeTrackColor
            else -> CardElevated
        },
        animationSpec = tween(150),
        label = "hwSwitchTrack",
    )
    val thumbOffset by animateDpAsState(
        targetValue = if (checked) 20.dp else 3.dp,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = 580f),
        label = "hwSwitchThumb",
    )
    // The checked knob is content on the active track: Pearl is 2.53:1 on Brand, BrandOn 6.21:1.
    val thumbColor by animateColorAsState(
        targetValue = when {
            !enabled -> Dim.copy(alpha = 0.5f)
            checked -> BrandOn
            else -> Pearl
        },
        animationSpec = tween(150),
        label = "hwSwitchThumbColor",
    )
    Box(
        modifier = modifier
            .width(42.dp)
            .height(24.dp)
            .clip(PillShape)
            .background(trackColor)
            .border(
                0.75.dp,
                when {
                    checked && enabled -> activeTrackColor
                    enabled -> FieldEdge
                    else -> FieldEdge.copy(alpha = 0.45f)
                },
                PillShape,
            )
            .semantics {
                stateDescription = if (checked) "On" else "Off"
            }
            .clickable(
                enabled = enabled,
                role = Role.Switch,
                onClick = {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    onCheckedChange(!checked)
                },
            ),
        contentAlignment = Alignment.CenterStart,
    ) {
        Box(
            modifier = Modifier
                .offset(x = thumbOffset)
                .size(18.dp)
                .clip(CircleShape)
                .background(thumbColor),
        )
    }
}

/**
 * Discrete LED segment fuel gauge (Teenage Engineering TP-7 / Nothing OS style).
 */
@Composable
fun DiscreteLedBar(
    fraction: Float,
    segments: Int = 20,
    activeColor: Color = BrandHover,
    warnColor: Color = Warn,
    trackColor: Color = CardElevated,
    barHeight: Dp = 7.dp,
    modifier: Modifier = Modifier,
) {
    val clamped = fraction.coerceIn(0f, 1f)
    val filled = if (clamped > 0f) (clamped * segments).toInt().coerceIn(1, segments) else 0
    val warnThreshold = (segments * 0.8f).toInt()
    Row(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(2.5.dp),
    ) {
        for (i in 0 until segments) {
            val fill = when {
                i < filled && i >= warnThreshold -> warnColor
                i < filled -> activeColor
                else -> trackColor
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(barHeight)
                    .clip(RoundedCornerShape(2.dp))
                    .background(fill),
            )
        }
    }
}

/**
 * Truthful dual-rail discrete LED oscilloscope driven by real NetworkHistory samples.
 */
@Composable
fun SwarmMeterBars(
    downSamples: List<Long>,
    upSamples: List<Long>,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier) {
        val bars = 18
        val gap = 2.dp.toPx()
        val bw = ((size.width - gap * (bars - 1)) / bars).coerceAtLeast(2f)
        val midY = size.height * 0.52f
        val dSlice = downSamples.takeLast(bars)
        val uSlice = upSamples.takeLast(bars)
        val maxVal = (dSlice + uSlice).maxOrNull()?.coerceAtLeast(128_000L) ?: 128_000L
        val dPad = bars - dSlice.size
        val uPad = bars - uSlice.size
        val corner = CornerRadius(1.5.dp.toPx(), 1.5.dp.toPx())
        for (i in 0 until bars) {
            val x = i * (bw + gap)
            val dVal = if (i >= dPad) dSlice[i - dPad] else 0L
            val uVal = if (i >= uPad) uSlice[i - uPad] else 0L
            val dFrac = (dVal.toFloat() / maxVal.toFloat()).coerceIn(0f, 1f)
            val uFrac = (uVal.toFloat() / maxVal.toFloat()).coerceIn(0f, 1f)
            // Quiet hardware baseline tick
            drawRect(
                color = Line,
                topLeft = Offset(x, midY - 0.5.dp.toPx()),
                size = Size(bw, 1.dp.toPx()),
            )
            if (dFrac > 0.02f) {
                val h = ((midY - 3.dp.toPx()) * dFrac).coerceAtLeast(2.dp.toPx())
                drawRoundRect(
                    color = BrandHover,
                    topLeft = Offset(x, midY - 2.dp.toPx() - h),
                    size = Size(bw, h),
                    cornerRadius = corner,
                )
            }
            if (uFrac > 0.02f) {
                val h = ((size.height - midY - 3.dp.toPx()) * uFrac).coerceAtLeast(2.dp.toPx())
                drawRoundRect(
                    color = Accent,
                    topLeft = Offset(x, midY + 2.dp.toPx()),
                    size = Size(bw, h),
                    cornerRadius = corner,
                )
            }
        }
    }
}

/**
 * Spring-gliding Pearl segmented rail for stepped choices and workspaces.
 */
@Composable
fun GlidingSegmentedRail(
    labels: List<String>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
    height: Dp = 40.dp,
    subtle: Boolean = false,
) {
    if (labels.isEmpty()) return
    val haptics = LocalHapticFeedback.current
    val safeIdx = selectedIndex.coerceIn(0, labels.lastIndex)
    BoxWithConstraints(
        modifier = modifier
            .fillMaxWidth()
            .height(height)
            .clip(RoundedCornerShape(13.dp))
            .background(CardBg)
            .padding(3.dp),
    ) {
        val segW = maxWidth / labels.size
        val slideX by animateDpAsState(
            targetValue = segW * safeIdx,
            animationSpec = spring(dampingRatio = 0.80f, stiffness = 540f),
            label = "glidingRailX",
        )
        Box(
            modifier = Modifier
                .offset(x = slideX)
                .width(segW)
                .fillMaxHeight()
                .clip(RoundedCornerShape(10.dp))
                .background(if (subtle) CardElevated else Pearl),
        )
        Row(modifier = Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically) {
            labels.forEachIndexed { idx, label ->
                val isSel = idx == safeIdx
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .clip(RoundedCornerShape(10.dp))
                        .clickable {
                            if (idx != safeIdx) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onSelect(idx)
                            }
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = label,
                        color = when {
                            isSel && subtle -> Ink
                            isSel -> PearlInk
                            else -> Dim
                        },
                        fontSize = 12.sp,
                        fontWeight = if (isSel) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/**
 * Family Wallet-inspired floating Dynamic Bottom Tray (replaces inline form walls).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DynamicInstrumentTray(
    eyebrow: String,
    title: String,
    onDismiss: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        modifier = Modifier.statusBarsPadding(),
        containerColor = Color.Transparent,
        scrimColor = Bg.copy(alpha = 0.80f),
        dragHandle = null,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp)
                .navigationBarsPadding()
                .imePadding()
                .padding(bottom = 12.dp)
                .cardSurface(HeroShape)
                .animateContentSize(spring(dampingRatio = 0.82f, stiffness = 480f))
                .verticalScroll(rememberScrollState())
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = eyebrow.uppercase(Locale.ROOT),
                        color = Dim,
                        fontSize = 10.5.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 1.2.sp,
                        maxLines = 1,
                    )
                    Text(
                        text = title,
                        color = Ink,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.4).sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(CardBg)
                        .tactilePress(onClick = onDismiss),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(CloseIcon, "Close", tint = Ink, modifier = Modifier.size(16.dp))
                }
            }
            HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
            content()
        }
    }
}

/**
 * Recessed dashed hardware cartridge socket for unpatched Debrid / Indexer slots.
 */
@Composable
fun UnpatchedCartridgeSlot(
    code: String,
    label: String,
    badgeHint: String? = null,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val dash = remember { PathEffect.dashPathEffect(floatArrayOf(10f, 8f), 0f) }
    Box(
        modifier = modifier
            .height(66.dp)
            .clip(CardShape)
            .background(CardBg.copy(alpha = 0.65f))
            .drawBehind {
                drawRoundRect(
                    color = Line,
                    cornerRadius = CornerRadius(14.dp.toPx(), 14.dp.toPx()),
                    style = Stroke(width = 1.dp.toPx(), pathEffect = dash),
                )
            }
            .tactilePress(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        Text(
            text = code,
            color = Dim,
            fontSize = 11.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.align(Alignment.TopStart),
        )
        Text(
            text = badgeHint ?: "+",
            color = if (badgeHint != null) Accent else Dim,
            fontSize = if (badgeHint != null) 9.5.sp else 14.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.align(Alignment.TopEnd),
        )
        Text(
            text = label,
            color = Ink,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.align(Alignment.BottomStart),
        )
    }
}

/**
 * Illuminated active hardware rack module for configured Debrid providers and Indexers.
 */
@Composable
fun ActiveRackModule(
    index: Int,
    code: String,
    accent: Color,
    title: String,
    monoDetail: String,
    testDetail: String?,
    testOk: Boolean?,
    testing: Boolean,
    onTest: () -> Unit,
    onConfigure: () -> Unit,
) {
    val railColor = when (testOk) {
        true -> Accent
        false -> Danger
        null -> accent
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .drawBehind {
                drawRect(
                    color = railColor,
                    topLeft = Offset.Zero,
                    size = Size(3.dp.toPx(), size.height),
                )
            }
            .tactilePress(onClick = onConfigure)
            .padding(start = 14.dp, end = 10.dp, top = 11.dp, bottom = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = "%02d".format(Locale.ROOT, index + 1),
            color = Dim,
            fontSize = 10.5.sp,
            fontFamily = FontFamily.Monospace,
            style = TabularNumStyle,
        )
        ProviderMonogramBadge(code = code, tint = accent)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = title,
                color = Ink,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (monoDetail.isNotBlank()) {
                Text(
                    text = monoDetail,
                    color = Dim,
                    fontSize = 11.5.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (testDetail != null) {
                Text(
                    text = testDetail,
                    color = if (testOk == true) Accent else Danger,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(CardBg)
                .tactilePress(enabled = !testing, onClick = onTest),
            contentAlignment = Alignment.Center,
        ) {
            if (testing) {
                CircularProgressIndicator(color = Pearl, strokeWidth = 1.75.dp, modifier = Modifier.size(14.dp))
            } else {
                Icon(ReplayIcon, "Test $title", tint = Ink, modifier = Modifier.size(16.dp))
            }
        }
    }
}

internal fun debridMonogram(type: String): String = when (type.trim().lowercase(Locale.ROOT)) {
    DebridProviderType.RealDebrid.id -> "RD"
    DebridProviderType.TorBox.id -> "TB"
    DebridProviderType.AllDebrid.id -> "AD"
    DebridProviderType.Premiumize.id -> "PM"
    DebridProviderType.DebridLink.id -> "DL"
    DebridProviderType.Torrin.id -> "TR"
    else -> type.take(2).uppercase(Locale.ROOT).ifBlank { "DB" }
}

internal fun debridAccent(type: String): Color = when (type.trim().lowercase(Locale.ROOT)) {
    DebridProviderType.RealDebrid.id -> Accent
    DebridProviderType.TorBox.id -> BrandHover
    DebridProviderType.AllDebrid.id -> Warn
    DebridProviderType.Premiumize.id -> Pearl
    else -> BrandHover
}

internal fun indexerMonogram(type: String): String = when (type.trim().lowercase(Locale.ROOT)) {
    IndexerProviderType.Stremio.id -> "ST"
    IndexerProviderType.Torznab.id -> "TZ"
    IndexerProviderType.Newznab.id -> "NZ"
    IndexerProviderType.Zilean.id -> "ZL"
    IndexerProviderType.Nyaa.id -> "NY"
    else -> type.take(2).uppercase(Locale.ROOT).ifBlank { "IX" }
}

internal fun indexerAccent(type: String): Color = when (type.trim().lowercase(Locale.ROOT)) {
    IndexerProviderType.Stremio.id -> BrandHover
    IndexerProviderType.Torznab.id -> Accent
    IndexerProviderType.Newznab.id -> Warn
    IndexerProviderType.Nyaa.id -> Danger
    else -> Pearl
}

@Composable
internal fun ProviderMonogramBadge(
    code: String,
    tint: Color,
    size: Dp = 36.dp,
) {
    Box(
        modifier = Modifier
            .size(size)
            .clip(ControlShape)
            .background(tint.copy(alpha = 0.14f)),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = code,
            color = tint,
            fontSize = 12.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = FontFamily.Monospace,
        )
    }
}
