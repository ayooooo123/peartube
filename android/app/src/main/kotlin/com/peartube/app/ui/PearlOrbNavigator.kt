package com.peartube.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.Room
import com.peartube.shared.clock
import kotlinx.coroutines.launch
import org.json.JSONObject
import kotlin.math.abs

private data class IslandRoomSlot(
    val room: Room,
    val label: String,
    val icon: ImageVector,
)

private val ISLAND_ROOMS = listOf(
    IslandRoomSlot(Room.Home, "Home", HomeIcon),
    IslandRoomSlot(Room.Watch, "Watch", WatchIcon),
    IslandRoomSlot(Room.Listen, "Listen", ListenIcon),
    IslandRoomSlot(Room.Search, "Find", SearchIcon),
)

/**
 * Live-switchable Bottom Experience Lab hosting all three flagship navigation + fused-media instruments:
 * - Option A: The Optical Loupe (iOS 26 Liquid Glass floating track + fused 60dp bar + detached P2P puck)
 * - Option B: The Hi-Fi Monolith (Family Wallet bezel-concentric deck + inline touch-and-hold scrubbing groove)
 * - Option C: The Kinetic Pendulum (minimal 54dp corner anchor + Art Jewel + two-stage thumb-arc fan)
 *
 * Switch live inside Settings -> Media -> Bottom Bar Lab to test every option on device.
 */
@Composable
fun PearlOrbNavigator(
    model: AppModel,
    current: Room,
    expanded: Boolean,
    onExpandedChange: (Boolean) -> Unit,
    musicProgress: Float?,
    menuBadgeActive: Boolean,
    hasCast: Boolean,
    peerCount: Int,
    onSelect: (Room) -> Unit,
    onOpenMusicFull: () -> Unit,
    onOpenAdd: () -> Unit,
    onOpenCast: () -> Unit,
    onOpenHood: () -> Unit,
    onOpenSettings: () -> Unit,
    onHeightChanged: (Int) -> Unit = {},
) {
    when (NavbarLabState.style) {
        NavbarStyle.OpticalLoupe -> OpticalLoupeNavigator(
            model = model,
            current = current,
            expanded = expanded,
            onExpandedChange = onExpandedChange,
            musicProgress = musicProgress,
            menuBadgeActive = menuBadgeActive,
            hasCast = hasCast,
            peerCount = peerCount,
            onSelect = onSelect,
            onOpenMusicFull = onOpenMusicFull,
            onOpenAdd = onOpenAdd,
            onOpenCast = onOpenCast,
            onOpenHood = onOpenHood,
            onOpenSettings = onOpenSettings,
            onHeightChanged = onHeightChanged,
        )
        NavbarStyle.HiFiMonolith -> HiFiMonolithNavigator(
            model = model,
            current = current,
            expanded = expanded,
            onExpandedChange = onExpandedChange,
            musicProgress = musicProgress,
            menuBadgeActive = menuBadgeActive,
            hasCast = hasCast,
            peerCount = peerCount,
            onSelect = onSelect,
            onOpenMusicFull = onOpenMusicFull,
            onOpenAdd = onOpenAdd,
            onOpenCast = onOpenCast,
            onOpenHood = onOpenHood,
            onOpenSettings = onOpenSettings,
            onHeightChanged = onHeightChanged,
        )
        NavbarStyle.KineticPendulum -> KineticPendulumNavigator(
            model = model,
            current = current,
            expanded = expanded,
            onExpandedChange = onExpandedChange,
            musicProgress = musicProgress,
            menuBadgeActive = menuBadgeActive,
            hasCast = hasCast,
            peerCount = peerCount,
            onSelect = onSelect,
            onOpenMusicFull = onOpenMusicFull,
            onOpenAdd = onOpenAdd,
            onOpenCast = onOpenCast,
            onOpenSettings = onOpenSettings,
            onHeightChanged = onHeightChanged,
        )
    }
}

// ============================================================================
// OPTION A: THE OPTICAL LOUPE (iOS 26 Liquid Glass x Dynamic Island)
// ============================================================================

@Composable
private fun OpticalLoupeNavigator(
    model: AppModel,
    current: Room,
    expanded: Boolean,
    onExpandedChange: (Boolean) -> Unit,
    musicProgress: Float?,
    menuBadgeActive: Boolean,
    hasCast: Boolean,
    peerCount: Int,
    onSelect: (Room) -> Unit,
    onOpenMusicFull: () -> Unit,
    onOpenAdd: () -> Unit,
    onOpenCast: () -> Unit,
    onOpenHood: () -> Unit,
    onOpenSettings: () -> Unit,
    onHeightChanged: (Int) -> Unit,
) {
    val musicState by model.musicState.collectAsState()
    val hasMusic = musicState.hasQueue && musicState.currentTrack != null
    val hasLiveCompanion = hasMusic || hasCast
    val haptics = LocalHapticFeedback.current
    val density = LocalDensity.current

    val currentIndex = when (current) {
        Room.Home -> 0
        Room.Watch -> 1
        Room.Listen -> 2
        Room.Search -> 3
        else -> 0
    }
    val activeRoom = ISLAND_ROOMS[currentIndex]

    var loupeUnfurled by remember { mutableStateOf(false) }
    var scrubIndex by remember { mutableStateOf<Int?>(null) }
    var barWidthPx by remember { mutableIntStateOf(1) }
    val dragThresholdPx = remember(density) { with(density) { 14.dp.toPx() } }
    val lensHitZonePx = remember(density) { with(density) { 64.dp.toPx() } }

    BackHandler(enabled = loupeUnfurled) {
        loupeUnfurled = false
        scrubIndex = null
    }

    LaunchedEffect(hasLiveCompanion, expanded) {
        if (!hasLiveCompanion || expanded) {
            loupeUnfurled = false
            scrubIndex = null
        }
    }

    val highlightIdx = scrubIndex ?: currentIndex
    val scrimAlpha by animateFloatAsState(
        targetValue = if (expanded) 1f else 0f,
        animationSpec = tween(180),
        label = "loupeScrim",
    )

    fun pickRoom(idx: Int) {
        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        loupeUnfurled = false
        scrubIndex = null
        onExpandedChange(false)
        onSelect(ISLAND_ROOMS[idx.coerceIn(0, 3)].room)
    }

    val latestHasLive by rememberUpdatedState(hasLiveCompanion)
    val latestUnfurled by rememberUpdatedState(loupeUnfurled)
    val latestWidth by rememberUpdatedState(barWidthPx)
    val latestPickRoom by rememberUpdatedState(::pickRoom)

    Box(modifier = Modifier.fillMaxSize()) {
        if (scrimAlpha > 0.01f) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Bg.copy(alpha = 0.62f * scrimAlpha))
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = { onExpandedChange(false) },
                    ),
            )
        }

        if (!expanded) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .height(84.dp)
                    .background(Brush.verticalGradient(0.0f to Color.Transparent, 1.0f to Bg.copy(alpha = 0.88f))),
            )
        }

        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // Detached Utility Tray morphing cleanly above the Optical Loupe
            AnimatedVisibility(
                visible = expanded,
                enter = fadeIn(tween(150)) + slideInVertically(spring(dampingRatio = 0.80f, stiffness = 500f)) { it / 3 },
                exit = fadeOut(tween(110)) + slideOutVertically(tween(120)) { it / 3 },
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .shadow(22.dp, RoundedCornerShape(22.dp))
                        .clip(RoundedCornerShape(22.dp))
                        .background(CardElevated)
                        .opticalFrame(RoundedCornerShape(22.dp))
                        .padding(horizontal = 10.dp, vertical = 10.dp),
                ) {
                    UtilityFourUpRow(
                        hasCast = hasCast,
                        peerCount = peerCount,
                        onOpenCast = { onExpandedChange(false); onOpenCast() },
                        onOpenAdd = { onExpandedChange(false); onOpenAdd() },
                        onOpenHood = { onExpandedChange(false); onOpenHood() },
                        onOpenSettings = { onExpandedChange(false); onOpenSettings() },
                    )
                }
            }

            // Main Row: Floating Optical Capsule + Detached 48dp Circular P2P Utility Puck
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .onSizeChanged { if (it.height > 0) onHeightChanged(it.height) },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val showFullRooms = !hasLiveCompanion || loupeUnfurled
                val capsuleHeight by animateDpAsState(
                    targetValue = if (hasLiveCompanion && !loupeUnfurled) 60.dp else 56.dp,
                    animationSpec = spring(dampingRatio = 0.82f, stiffness = 520f),
                    label = "loupeHeight",
                )
                val capsuleShape = RoundedCornerShape(30.dp)
                val rimAccent = when {
                    hasCast -> Accent.copy(alpha = 0.36f)
                    hasMusic -> BrandHover.copy(alpha = 0.34f)
                    else -> GlassBorder.copy(alpha = 0.28f)
                }

                Box(
                    modifier = Modifier
                        .weight(1f)
                        .height(capsuleHeight)
                        .onSizeChanged { if (it.width > 0) barWidthPx = it.width }
                        .shadow(18.dp, capsuleShape)
                        .clip(capsuleShape)
                        .background(CardBg)
                        .border(0.75.dp, rimAccent, capsuleShape)
                        .pointerInput(dragThresholdPx, lensHitZonePx) {
                            var dragging = false
                            var currentX = 0f
                            var totalX = 0f
                            detectHorizontalDragGestures(
                                onDragStart = { start ->
                                    val live = latestHasLive && !latestUnfurled
                                    val hitLens = !live || start.x <= lensHitZonePx
                                    dragging = hitLens
                                    currentX = start.x
                                    totalX = 0f
                                },
                                onDragEnd = {
                                    if (dragging && scrubIndex != null) {
                                        latestPickRoom(scrubIndex ?: currentIndex)
                                    }
                                    dragging = false
                                    scrubIndex = null
                                },
                                onDragCancel = {
                                    dragging = false
                                    scrubIndex = null
                                },
                                onHorizontalDrag = { change, dragAmount ->
                                    if (!dragging) return@detectHorizontalDragGestures
                                    totalX += dragAmount
                                    currentX += dragAmount
                                    if (abs(totalX) > dragThresholdPx) {
                                        change.consume()
                                        if (latestHasLive && !latestUnfurled) {
                                            loupeUnfurled = true
                                        }
                                        val w = latestWidth.coerceAtLeast(1)
                                        val idx = ((currentX / w.toFloat()) * 4f).toInt().coerceIn(0, 3)
                                        if (scrubIndex != idx) {
                                            scrubIndex = idx
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        }
                                    }
                                },
                            )
                        },
                ) {
                    if (showFullRooms) {
                        // Full 4-room Refractive Pearl Loupe track
                        BoxWithConstraints(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(4.dp),
                        ) {
                            val slotW = maxWidth / 4
                            val loupeX by animateDpAsState(
                                targetValue = slotW * highlightIdx,
                                animationSpec = spring(dampingRatio = 0.74f, stiffness = 520f),
                                label = "loupeLensX",
                            )
                            // Refractive frosted Pearl optical lens
                            Box(
                                modifier = Modifier
                                    .offset(x = loupeX)
                                    .width(slotW)
                                    .fillMaxHeight()
                                    .clip(PillShape)
                                    .background(Pearl.copy(alpha = 0.16f))
                                    .border(0.75.dp, Pearl.copy(alpha = 0.42f), PillShape),
                            )
                            Row(
                                modifier = Modifier.fillMaxSize(),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                ISLAND_ROOMS.forEachIndexed { idx, slot ->
                                    val active = idx == highlightIdx
                                    val scale by animateFloatAsState(
                                        targetValue = if (scrubIndex == idx) 1.12f else 1f,
                                        animationSpec = spring(dampingRatio = 0.65f, stiffness = 620f),
                                        label = "loupeScale$idx",
                                    )
                                    Column(
                                        modifier = Modifier
                                            .weight(1f)
                                            .fillMaxHeight()
                                            .graphicsLayer { scaleX = scale; scaleY = scale }
                                            .clip(PillShape)
                                            .semantics {
                                                role = Role.Tab
                                                selected = currentIndex == idx
                                                contentDescription = slot.label
                                            }
                                            .clickable { pickRoom(idx) },
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.Center,
                                    ) {
                                        Icon(
                                            imageVector = slot.icon,
                                            contentDescription = null,
                                            tint = if (active) Pearl else Dim,
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Text(
                                            text = slot.label,
                                            color = if (active) Pearl else Dim,
                                            fontSize = 10.sp,
                                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                            maxLines = 1,
                                        )
                                    }
                                }
                            }
                        }
                    } else {
                        // FUSED 60dp BAR: [Room Lens] | [Live Media / Cast Stage] + flush 2dp progress filament
                        Box(modifier = Modifier.fillMaxSize()) {
                            Row(
                                modifier = Modifier.fillMaxSize(),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                // Left Room Lens trigger (tap to unfurl rooms, or slide right to scrub!)
                                Box(
                                    modifier = Modifier
                                        .padding(start = 6.dp)
                                        .size(44.dp)
                                        .clip(CircleShape)
                                        .background(Pearl.copy(alpha = 0.14f))
                                        .border(0.75.dp, Pearl.copy(alpha = 0.36f), CircleShape)
                                        .testTag("nav.anchor")
                                        .semantics {
                                            contentDescription = "Navigation: ${activeRoom.label}. Tap or slide right to switch rooms"
                                        }
                                        .clickable {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            loupeUnfurled = true
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        imageVector = activeRoom.icon,
                                        contentDescription = null,
                                        tint = Pearl,
                                        modifier = Modifier.size(19.dp),
                                    )
                                }
                                Spacer(Modifier.width(6.dp))
                                Box(Modifier.width(0.5.dp).height(26.dp).background(Line))
                                if (hasCast) {
                                    FusedIslandCastStrip(
                                        model = model,
                                        modifier = Modifier.weight(1f).fillMaxHeight(),
                                    )
                                } else if (hasMusic) {
                                    FusedIslandMiniPlayer(
                                        model = model,
                                        onOpenFull = onOpenMusicFull,
                                        modifier = Modifier.weight(1f).fillMaxHeight(),
                                    )
                                }
                            }
                        }
                    }
                }

                // Detached 48dp Circular Pearl Utility Puck ringed by live P2P status arc
                Box(
                    modifier = Modifier
                        .size(50.dp)
                        .shadow(16.dp, CircleShape)
                        .clip(CircleShape)
                        .background(if (expanded) Pearl else CardBg)
                        .testTag(ContractIds.navMenu)
                        .semantics { contentDescription = if (expanded) "Close utilities" else "Open node and settings" }
                        .tactilePress {
                            loupeUnfurled = false
                            onExpandedChange(!expanded)
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        val sw = 1.75.dp.toPx()
                        val ringColor = when {
                            expanded -> Pearl
                            menuBadgeActive -> BrandHover
                            peerCount > 0 -> Accent
                            else -> Line
                        }
                        drawCircle(
                            color = ringColor.copy(alpha = if (expanded) 0f else 0.55f),
                            radius = size.minDimension / 2f - sw,
                            style = Stroke(width = sw),
                        )
                        val prog = if (hasCast) null else musicProgress
                        if (!expanded && prog != null && prog > 0f) {
                            drawArc(
                                color = Brand,
                                startAngle = -90f,
                                sweepAngle = 360f * prog.coerceIn(0.03f, 1f),
                                useCenter = false,
                                topLeft = Offset(sw, sw),
                                size = Size(size.width - sw * 2, size.height - sw * 2),
                                style = Stroke(width = sw, cap = StrokeCap.Round),
                            )
                        }
                    }
                    Icon(
                        imageVector = if (expanded) CloseIcon else MoreVertIcon,
                        contentDescription = null,
                        tint = if (expanded) PearlInk else Ink,
                        modifier = Modifier.size(21.dp),
                    )
                }
            }
        }
    }
}

// ============================================================================
// OPTION B: THE HI-FI MONOLITH (Family Wallet x Teenage Engineering Deck)
// ============================================================================

@Composable
private fun HiFiMonolithNavigator(
    model: AppModel,
    current: Room,
    expanded: Boolean,
    onExpandedChange: (Boolean) -> Unit,
    musicProgress: Float?,
    menuBadgeActive: Boolean,
    hasCast: Boolean,
    peerCount: Int,
    onSelect: (Room) -> Unit,
    onOpenMusicFull: () -> Unit,
    onOpenAdd: () -> Unit,
    onOpenCast: () -> Unit,
    onOpenHood: () -> Unit,
    onOpenSettings: () -> Unit,
    onHeightChanged: (Int) -> Unit,
) {
    val musicState by model.musicState.collectAsState()
    val castState by model.cast.collectAsState()
    val ccStatus by model.chromecastStatus.collectAsState()
    val hasMusic = musicState.hasQueue && musicState.currentTrack != null
    val hasLiveCompanion = hasMusic || hasCast
    val castProgress = remember(castState, ccStatus) {
        val session = castState.session
        if (session != null) {
            val dur = session.state.durationMs ?: 0L
            if (dur > 0L) (session.state.positionMs.toFloat() / dur.toFloat()).coerceIn(0f, 1f) else 0f
        } else if (ccStatus.active && ccStatus.duration > 0.0) {
            (ccStatus.currentTime / ccStatus.duration).toFloat().coerceIn(0f, 1f)
        } else {
            0f
        }
    }
    val haptics = LocalHapticFeedback.current
    val density = LocalDensity.current

    val currentIndex = when (current) {
        Room.Home -> 0
        Room.Watch -> 1
        Room.Listen -> 2
        Room.Search -> 3
        else -> 0
    }

    var mediaTucked by remember { mutableStateOf(false) }
    var scrubbingGroove by remember { mutableStateOf(false) }
    var scrubFraction by remember { mutableFloatStateOf(0f) }
    var grooveWidthPx by remember { mutableIntStateOf(1) }
    val swipeThresholdPx = remember(density) { with(density) { 28.dp.toPx() } }

    LaunchedEffect(hasLiveCompanion, hasCast) {
        if (!hasLiveCompanion) {
            mediaTucked = false
            scrubbingGroove = false
        } else if (hasCast) {
            scrubbingGroove = false
        }
    }

    val scrimAlpha by animateFloatAsState(
        targetValue = if (expanded) 1f else 0f,
        animationSpec = tween(180),
        label = "monolithScrim",
    )
    val monolithShape = RoundedCornerShape(26.dp)
    val liveProgress = musicProgress ?: 0f
    val displayFraction = if (scrubbingGroove) scrubFraction else liveProgress
    val durationMs = musicState.durationMs ?: 0L

    Box(modifier = Modifier.fillMaxSize()) {
        if (scrimAlpha > 0.01f) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Bg.copy(alpha = 0.62f * scrimAlpha))
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = { onExpandedChange(false) },
                    ),
            )
        }

        if (!expanded) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .height(92.dp)
                    .background(Brush.verticalGradient(0.0f to Color.Transparent, 1.0f to Bg.copy(alpha = 0.90f))),
            )
        }

        // Single bezel-concentric matte-obsidian Monolith
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 10.dp, vertical = 10.dp)
                .onSizeChanged { if (it.height > 0 && !expanded) onHeightChanged(it.height) }
                .shadow(24.dp, monolithShape)
                .clip(monolithShape)
                .background(CardBg)
                .opticalFrame(monolithShape)
                .animateContentSize(spring(dampingRatio = 0.80f, stiffness = 480f)),
        ) {
            // Precision Top Status Filament / Pull Handle (pull up or tap to morph Utilities in place!)
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(18.dp)
                    .pointerInput(swipeThresholdPx, expanded, hasLiveCompanion) {
                        var totalY = 0f
                        detectVerticalDragGestures(
                            onDragStart = { totalY = 0f },
                            onDragEnd = {
                                if (!expanded && totalY < -swipeThresholdPx) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onExpandedChange(true)
                                } else if (expanded && totalY > swipeThresholdPx) {
                                    onExpandedChange(false)
                                } else if (!expanded && hasLiveCompanion && totalY > swipeThresholdPx) {
                                    mediaTucked = true
                                }
                            },
                            onVerticalDrag = { _, dragAmount -> totalY += dragAmount },
                        )
                    }
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onExpandedChange(!expanded)
                        },
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .width(34.dp)
                        .height(3.dp)
                        .clip(PillShape)
                        .background(
                            when {
                                expanded -> Pearl
                                hasCast -> Accent
                                menuBadgeActive -> BrandHover
                                peerCount > 0 -> Accent.copy(alpha = 0.80f)
                                else -> Line
                            },
                        ),
                )
            }

            // IN-PLACE MORPHED UTILITY BAY (Family Wallet single-chassis pattern)
            if (expanded) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp)
                        .padding(bottom = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    UtilityFourUpRow(
                        hasCast = hasCast,
                        peerCount = peerCount,
                        onOpenCast = { onExpandedChange(false); onOpenCast() },
                        onOpenAdd = { onExpandedChange(false); onOpenAdd() },
                        onOpenHood = { onExpandedChange(false); onOpenHood() },
                        onOpenSettings = { onExpandedChange(false); onOpenSettings() },
                    )
                    HorizontalDivider(thickness = 0.5.dp, color = Line)
                }
            }

            // UPPER MEDIA BAY + INLINE TACTILE SCRUBBING GROOVE (when music or cast is active)
            if (hasLiveCompanion && !mediaTucked && !expanded) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp)
                            .padding(horizontal = 4.dp),
                    ) {
                        if (hasCast) {
                            FusedIslandCastStrip(
                                model = model,
                                modifier = Modifier.fillMaxSize(),
                            )
                        } else if (hasMusic) {
                            FusedIslandMiniPlayer(
                                model = model,
                                onOpenFull = onOpenMusicFull,
                                showBottomBar = false,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    }

                    if (hasCast) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(10.dp)
                                .padding(horizontal = 12.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(2.dp)
                                    .clip(PillShape)
                                    .background(Accent.copy(alpha = 0.22f)),
                            ) {
                                if (castProgress > 0f) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxHeight()
                                            .fillMaxWidth(castProgress.coerceIn(0f, 1f))
                                            .clip(PillShape)
                                            .background(Accent),
                                    )
                                }
                            }
                        }
                    } else {
                        // SIGNATURE INTERACTION: Illuminated Center Progress Groove
                        // Comfortable 18dp resting touch strip (visual 2dp groove) swells to 26dp while scrubbing!
                        val grooveHeight by animateDpAsState(
                            targetValue = if (scrubbingGroove) 26.dp else 18.dp,
                            animationSpec = spring(dampingRatio = 0.72f, stiffness = 560f),
                            label = "monolithGrooveH",
                        )
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(grooveHeight)
                                .padding(horizontal = 12.dp)
                                .onSizeChanged { if (it.width > 0) grooveWidthPx = it.width }
                                .pointerInput(durationMs) {
                                    if (!hasMusic || durationMs <= 0L) return@pointerInput
                                    var lastStep = -1
                                    detectHorizontalDragGestures(
                                        onDragStart = { offset ->
                                            scrubbingGroove = true
                                            val w = grooveWidthPx.coerceAtLeast(1)
                                            scrubFraction = (offset.x / w.toFloat()).coerceIn(0f, 1f)
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        },
                                        onDragEnd = {
                                            val targetMs = (durationMs * scrubFraction).toLong().coerceIn(0L, durationMs)
                                            model.music.seekTo(targetMs)
                                            scrubbingGroove = false
                                        },
                                        onDragCancel = { scrubbingGroove = false },
                                        onHorizontalDrag = { change, _ ->
                                            change.consume()
                                            val w = grooveWidthPx.coerceAtLeast(1)
                                            scrubFraction = (change.position.x / w.toFloat()).coerceIn(0f, 1f)
                                            val step = (scrubFraction * 24f).toInt()
                                            if (step != lastStep) {
                                                lastStep = step
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            }
                                        },
                                    )
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            val barH = if (scrubbingGroove) 6.dp else 2.dp
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(barH)
                                    .clip(PillShape)
                                    .background(CardElevated),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxHeight()
                                        .fillMaxWidth(displayFraction.coerceIn(0f, 1f))
                                        .clip(PillShape)
                                        .background(if (scrubbingGroove) Pearl else BrandHover),
                                )
                            }
                            if (scrubbingGroove && durationMs > 0L) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = clock((durationMs * scrubFraction).toLong()),
                                        color = Pearl,
                                        fontSize = 10.sp,
                                        fontFamily = FontFamily.Monospace,
                                        style = TabularNumStyle,
                                    )
                                    Text(
                                        text = clock(durationMs),
                                        color = Dim,
                                        fontSize = 10.sp,
                                        fontFamily = FontFamily.Monospace,
                                        style = TabularNumStyle,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // LOWER RAIL: Always 1-tap accessible 4-Room Channel + optional Tucked Art Jewel + Utility trigger
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 8.dp, end = 8.dp, top = 2.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                BoxWithConstraints(
                    modifier = Modifier
                        .weight(1f)
                        .height(44.dp)
                        .clip(RoundedCornerShape(16.dp))
                        .background(Bg.copy(alpha = 0.55f))
                        .padding(3.dp),
                ) {
                    val slotW = maxWidth / 4
                    val pillX by animateDpAsState(
                        targetValue = slotW * currentIndex,
                        animationSpec = spring(dampingRatio = 0.78f, stiffness = 540f),
                        label = "monolithPillX",
                    )
                    Box(
                        modifier = Modifier
                            .offset(x = pillX)
                            .width(slotW)
                            .fillMaxHeight()
                            .clip(RoundedCornerShape(13.dp))
                            .background(Pearl),
                    )
                    Row(modifier = Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically) {
                        ISLAND_ROOMS.forEachIndexed { idx, slot ->
                            val active = idx == currentIndex
                            Row(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxHeight()
                                    .clip(RoundedCornerShape(13.dp))
                                    .semantics {
                                        role = Role.Tab
                                        selected = active
                                        contentDescription = slot.label
                                    }
                                    .clickable {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        onExpandedChange(false)
                                        onSelect(slot.room)
                                    },
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(
                                    imageVector = slot.icon,
                                    contentDescription = null,
                                    tint = if (active) PearlInk else Dim,
                                    modifier = Modifier.size(17.dp),
                                )
                                if (active) {
                                    Spacer(Modifier.width(4.dp))
                                    Text(
                                        text = slot.label,
                                        color = PearlInk,
                                        fontSize = 11.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                }

                // Tucked spinning-art jewel (or Cast untuck badge when casting without music!) OR Utility toggle button
                val track = musicState.currentTrack
                if (hasLiveCompanion && mediaTucked) {
                    Box(
                        modifier = Modifier
                            .size(44.dp)
                            .clip(CircleShape)
                            .background(CardElevated)
                            .semantics { contentDescription = "Show playback controls" }
                            .tactilePress { mediaTucked = false },
                        contentAlignment = Alignment.Center,
                    ) {
                        if (hasCast) {
                            Icon(CastConnectedIcon, null, tint = Accent, modifier = Modifier.size(20.dp))
                        } else if (track != null) {
                            AlbumSleeve(
                                hue = track.hue,
                                seed = track.seed,
                                monogramText = track.monogramText,
                                artist = track.artist,
                                albumName = track.album.ifBlank { track.title },
                                artUrl = track.artUrl.takeIf { it.isNotBlank() },
                                cornerRadius = 18.dp,
                                fontSize = 10.sp,
                                modifier = Modifier.size(34.dp),
                            )
                        } else {
                            Icon(CastConnectedIcon, null, tint = Accent, modifier = Modifier.size(20.dp))
                        }
                    }
                } else {
                    Box(
                        modifier = Modifier
                            .size(44.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(if (expanded) Pearl else CardElevated)
                            .testTag(ContractIds.navMenu)
                            .semantics { contentDescription = "More controls" }
                            .tactilePress { onExpandedChange(!expanded) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (expanded) CloseIcon else MoreVertIcon,
                            contentDescription = null,
                            tint = if (expanded) PearlInk else Ink,
                            modifier = Modifier.size(19.dp),
                        )
                    }
                }
            }
        }
    }
}

// ============================================================================
// OPTION C: THE KINETIC PENDULUM (Minimal Corner Anchor + Two-Stage Fan)
// ============================================================================

@Composable
private fun KineticPendulumNavigator(
    model: AppModel,
    current: Room,
    expanded: Boolean,
    onExpandedChange: (Boolean) -> Unit,
    musicProgress: Float?,
    menuBadgeActive: Boolean,
    hasCast: Boolean,
    peerCount: Int,
    onSelect: (Room) -> Unit,
    onOpenMusicFull: () -> Unit,
    onOpenAdd: () -> Unit,
    onOpenCast: () -> Unit,
    onOpenSettings: () -> Unit,
    onHeightChanged: (Int) -> Unit,
) {
    val musicState by model.musicState.collectAsState()
    val hasMusic = musicState.hasQueue && musicState.currentTrack != null
    val hasLiveCompanion = hasMusic || hasCast
    val onRight = NavbarLabState.pendulumOnRight

    val currentIndex = when (current) {
        Room.Home -> 0
        Room.Watch -> 1
        Room.Listen -> 2
        Room.Search -> 3
        else -> 0
    }
    val activeRoom = ISLAND_ROOMS[currentIndex]

    val scrimAlpha by animateFloatAsState(
        targetValue = if (expanded) 1f else 0f,
        animationSpec = tween(180),
        label = "pendulumScrim",
    )

    Box(modifier = Modifier.fillMaxSize()) {
        if (scrimAlpha > 0.01f) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Bg.copy(alpha = 0.64f * scrimAlpha))
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = { onExpandedChange(false) },
                    ),
            )
        }

        Column(
            modifier = Modifier
                .align(if (onRight) Alignment.BottomEnd else Alignment.BottomStart)
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 14.dp),
            horizontalAlignment = if (onRight) Alignment.End else Alignment.Start,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // Two-Stage Kinetic Command Fan anchored to the thumb corner
            AnimatedVisibility(
                visible = expanded,
                enter = fadeIn(tween(140)) + slideInVertically(spring(dampingRatio = 0.78f, stiffness = 520f)) { it / 3 },
                exit = fadeOut(tween(110)) + slideOutVertically(tween(120)) { it / 3 },
            ) {
                Column(
                    modifier = Modifier
                        .widthIn(max = 310.dp)
                        .shadow(24.dp, RoundedCornerShape(24.dp))
                        .clip(RoundedCornerShape(24.dp))
                        .background(CardElevated)
                        .opticalFrame(RoundedCornerShape(24.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    // Stage 1: Rooms (2x2 high-speed thumb pads)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ISLAND_ROOMS.take(2).forEachIndexed { idx, slot ->
                            PendulumRoomPad(
                                slot = slot,
                                selected = currentIndex == idx,
                                onClick = {
                                    onExpandedChange(false)
                                    onSelect(slot.room)
                                },
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ISLAND_ROOMS.drop(2).forEachIndexed { offset, slot ->
                            val idx = offset + 2
                            PendulumRoomPad(
                                slot = slot,
                                selected = currentIndex == idx,
                                onClick = {
                                    onExpandedChange(false)
                                    onSelect(slot.room)
                                },
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                    HorizontalDivider(thickness = 0.5.dp, color = Line)
                    // Slim 3-action footer (Node HUD is already on the top-right bar; handedness lives in Settings -> Media)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        PendulumUtilityChip(
                            icon = AddIcon,
                            label = "Add",
                            tint = Ink,
                            onClick = { onExpandedChange(false); onOpenAdd() },
                            modifier = Modifier.weight(1f),
                        )
                        PendulumUtilityChip(
                            icon = if (hasCast) CastConnectedIcon else CastIcon,
                            label = "Cast",
                            tint = if (hasCast) Accent else Ink,
                            onClick = { onExpandedChange(false); onOpenCast() },
                            modifier = Modifier.weight(1f),
                        )
                        PendulumUtilityChip(
                            icon = SettingsIcon,
                            label = "Settings",
                            tint = Ink,
                            onClick = { onExpandedChange(false); onOpenSettings() },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            // Resting Minimal Corner Anchor OR Art Jewel + Ribbon
            val anchorShape = PillShape
            if (!hasLiveCompanion) {
                // Ultra-minimal 54dp corner pill (~82% of bottom edge remains open!)
                Row(
                    modifier = Modifier
                        .height(54.dp)
                        .onSizeChanged { if (it.height > 0) onHeightChanged(it.height) }
                        .shadow(18.dp, anchorShape)
                        .clip(anchorShape)
                        .background(CardBg)
                        .border(0.75.dp, Pearl.copy(alpha = 0.24f), anchorShape)
                        .testTag(ContractIds.navMenu)
                        .semantics { contentDescription = "Navigation: ${activeRoom.label}. Tap to open fan" }
                        .tactilePress { onExpandedChange(!expanded) }
                        .padding(start = 8.dp, end = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(modifier = Modifier.size(38.dp), contentAlignment = Alignment.Center) {
                        Canvas(modifier = Modifier.fillMaxSize()) {
                            drawCircle(color = Pearl, radius = size.minDimension / 2f - 2.dp.toPx())
                            val ringColor = when {
                                menuBadgeActive -> BrandHover
                                peerCount > 0 -> Accent
                                else -> Color.Transparent
                            }
                            if (ringColor != Color.Transparent) {
                                drawCircle(
                                    color = ringColor,
                                    radius = size.minDimension / 2f - 1.dp.toPx(),
                                    style = Stroke(width = 1.5.dp.toPx()),
                                )
                            }
                        }
                        Icon(
                            imageVector = if (expanded) CloseIcon else activeRoom.icon,
                            contentDescription = null,
                            tint = PearlInk,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    Text(
                        text = activeRoom.label,
                        color = Ink,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            } else {
                // Playing or casting state: Asymmetric Jewel + compact Ribbon (~72% max width)
                val track = musicState.currentTrack
                val castState by model.cast.collectAsState()
                val castReconnecting by model.castReconnecting.collectAsState()
                val lastCastSession by model.lastCastSession.collectAsState()
                val ccStatus by model.chromecastStatus.collectAsState()
                val isCc = castState.session == null && ccStatus.active
                val castSession = if (isCc) null else (castState.session ?: lastCastSession.takeIf { castReconnecting })
                val castReceiverName = if (isCc) {
                    ccStatus.device?.name.orEmpty().ifBlank { "Chromecast" }
                } else {
                    castSession?.receiverName.orEmpty().ifBlank { "TV" }
                }
                val castTitle = if (isCc) {
                    ccStatus.title.ifBlank { castReceiverName }
                } else {
                    castSession?.state?.entry?.title?.ifBlank { castReceiverName } ?: castReceiverName
                }
                val castPlaying = if (isCc) {
                    ccStatus.playerState.equals("PLAYING", ignoreCase = true) ||
                        ccStatus.playerState.equals("BUFFERING", ignoreCase = true)
                } else {
                    castSession?.state?.playing == true
                }
                val castSubtitle = when {
                    !isCc && castState.session == null && castReconnecting -> "Reconnecting…"
                    castPlaying -> "Casting to $castReceiverName"
                    else -> "Paused on $castReceiverName"
                }
                Row(
                    modifier = Modifier
                        .widthIn(max = 290.dp)
                        .height(54.dp)
                        .onSizeChanged { if (it.height > 0) onHeightChanged(it.height) }
                        .shadow(20.dp, anchorShape)
                        .clip(anchorShape)
                        .background(CardBg)
                        .border(
                            0.75.dp,
                            if (hasCast) Accent.copy(alpha = 0.45f) else BrandHover.copy(alpha = 0.35f),
                            anchorShape,
                        )
                        .padding(horizontal = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    // Thumb-side Room Trigger
                    Box(
                        modifier = Modifier
                            .size(40.dp)
                            .clip(CircleShape)
                            .background(Pearl)
                            .testTag(ContractIds.navMenu)
                            .semantics { contentDescription = "Navigation: ${activeRoom.label}. Tap to open fan" }
                            .tactilePress { onExpandedChange(!expanded) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (expanded) CloseIcon else activeRoom.icon,
                            contentDescription = null,
                            tint = PearlInk,
                            modifier = Modifier.size(18.dp),
                        )
                    }

                    // Cast badge or Art Jewel with 360-degree violet progress ring
                    Box(
                        modifier = Modifier
                            .size(42.dp)
                            .tactilePress {
                                if (hasCast) onOpenCast() else if (hasMusic) onOpenMusicFull() else onOpenCast()
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        if (hasCast) {
                            Box(
                                modifier = Modifier
                                    .size(34.dp)
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(Accent.copy(alpha = 0.16f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = if (isCc) CastIcon else TvIcon,
                                    contentDescription = null,
                                    tint = Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        } else if (hasMusic && track != null) {
                            AlbumSleeve(
                                hue = track.hue,
                                seed = track.seed,
                                monogramText = track.monogramText,
                                artist = track.artist,
                                albumName = track.album.ifBlank { track.title },
                                artUrl = track.artUrl.takeIf { it.isNotBlank() },
                                cornerRadius = 18.dp,
                                fontSize = 10.sp,
                                modifier = Modifier.size(34.dp),
                            )
                            val prog = musicProgress ?: 0f
                            if (prog > 0f) {
                                Canvas(modifier = Modifier.fillMaxSize()) {
                                    val sw = 2.dp.toPx()
                                    drawArc(
                                        color = BrandHover,
                                        startAngle = -90f,
                                        sweepAngle = 360f * prog.coerceIn(0.03f, 1f),
                                        useCenter = false,
                                        topLeft = Offset(sw / 2f, sw / 2f),
                                        size = Size(size.width - sw, size.height - sw),
                                        style = Stroke(width = sw, cap = StrokeCap.Round),
                                    )
                                }
                            }
                        } else {
                            Icon(TvIcon, null, tint = Accent, modifier = Modifier.size(20.dp))
                        }
                    }

                    // Compact title ribbon + Play/Pause
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .clickable { if (hasCast) onOpenCast() else if (hasMusic) onOpenMusicFull() else onOpenCast() },
                    ) {
                        Text(
                            text = if (hasCast) castTitle else (track?.title ?: "Casting"),
                            color = Ink,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = if (hasCast) castSubtitle else (track?.artist?.ifBlank { track.album } ?: "Live TV"),
                            color = if (hasCast) Accent else Dim,
                            fontSize = 10.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (hasCast) {
                        CompactCinemaIcon(
                            icon = if (castPlaying) PauseIcon else PlayIcon,
                            description = if (castPlaying) "Pause" else "Play",
                            tint = Pearl,
                            size = 34.dp,
                            iconSize = 19.dp,
                            onClick = {
                                if (isCc) {
                                    model.controlChromecast(if (castPlaying) "pause" else "play")
                                } else {
                                    model.sendCastControl(JSONObject().put("action", "togglePlay"))
                                }
                            },
                        )
                    } else if (hasMusic) {
                        CompactCinemaIcon(
                            icon = if (musicState.playing) PauseIcon else PlayIcon,
                            description = if (musicState.playing) "Pause" else "Play",
                            tint = Pearl,
                            size = 34.dp,
                            iconSize = 19.dp,
                            onClick = { model.music.togglePlayPause() },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PendulumRoomPad(
    slot: IslandRoomSlot,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .height(46.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(if (selected) Pearl else CardBg)
            .semantics {
                role = Role.Tab
                this.selected = selected
                contentDescription = slot.label
            }
            .tactilePress(onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = slot.icon,
            contentDescription = null,
            tint = if (selected) PearlInk else Dim,
            modifier = Modifier.size(17.dp),
        )
        Text(
            text = slot.label,
            color = if (selected) PearlInk else Ink,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun PendulumUtilityChip(
    icon: ImageVector,
    label: String,
    tint: Color,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .height(40.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(CardBg)
            .tactilePress(onClick = onClick)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
    ) {
        Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(15.dp))
        Text(label, color = Ink, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, maxLines = 1)
    }
}

// ============================================================================
// SHARED FUSED UTILITIES & MINI-PLAYER / CAST STRIPS
// ============================================================================

@Composable
private fun UtilityFourUpRow(
    hasCast: Boolean,
    peerCount: Int,
    onOpenCast: () -> Unit,
    onOpenAdd: () -> Unit,
    onOpenHood: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IslandUtilityItem(
            icon = TvIcon,
            label = if (hasCast) "Casting" else "TVs",
            tint = if (hasCast) Accent else Ink,
            onClick = onOpenCast,
            modifier = Modifier.weight(1f),
        )
        IslandUtilityItem(
            icon = AddIcon,
            label = "Add Link",
            tint = Pearl,
            onClick = onOpenAdd,
            modifier = Modifier.weight(1f),
        )
        IslandUtilityItem(
            icon = GlobeIcon,
            label = if (peerCount > 0) "$peerCount peers" else "Node",
            tint = if (peerCount > 0) Accent else Dim,
            onClick = onOpenHood,
            modifier = Modifier.weight(1f),
        )
        IslandUtilityItem(
            icon = SettingsIcon,
            label = "Settings",
            tint = Ink,
            onClick = onOpenSettings,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun IslandUtilityItem(
    icon: ImageVector,
    label: String,
    tint: Color,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .tactilePress(onClick = onClick)
            .padding(vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = label,
            tint = tint,
            modifier = Modifier.size(19.dp),
        )
        Text(
            text = label,
            color = Ink.copy(alpha = 0.88f),
            fontSize = 11.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun FusedIslandMiniPlayer(
    model: AppModel,
    onOpenFull: () -> Unit,
    showBottomBar: Boolean = true,
    modifier: Modifier = Modifier,
) {
    val state by model.musicState.collectAsState()
    val track = state.currentTrack ?: return
    val progress = state.durationMs?.takeIf { it > 0L }
        ?.let { (state.positionMs.toFloat() / it).coerceIn(0f, 1f) }
        ?: 0f
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val latestOnOpenFull by rememberUpdatedState(onOpenFull)
    val horizThresholdPx = remember(density) { with(density) { 48.dp.toPx() } }
    val downThresholdPx = remember(density) { with(density) { 36.dp.toPx() } }
    val upThresholdPx = remember(density) { with(density) { 36.dp.toPx() } }
    val maxDragPx = remember(density) { with(density) { 88.dp.toPx() } }
    val dragX = remember { Animatable(0f) }
    val dragY = remember { Animatable(0f) }

    Box(
        modifier = modifier
            .graphicsLayer {
                translationX = dragX.value * 0.35f
                val pullDown = dragY.value.coerceAtLeast(0f)
                translationY = pullDown * 0.5f
                alpha = (1f - (pullDown / (downThresholdPx * 2.2f))).coerceIn(0.35f, 1f)
            }
            .pointerInput(horizThresholdPx, upThresholdPx, downThresholdPx) {
                var totalX = 0f
                var totalY = 0f
                detectDragGestures(
                    onDragStart = {
                        totalX = 0f
                        totalY = 0f
                        scope.launch { dragX.stop(); dragY.stop() }
                    },
                    onDragEnd = {
                        val dismissed = abs(totalY) > abs(totalX) && totalY > downThresholdPx
                        when {
                            dismissed -> {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                model.music.stopMusic()
                            }
                            abs(totalY) > abs(totalX) && totalY < -upThresholdPx -> {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                latestOnOpenFull()
                            }
                            totalX < -horizThresholdPx -> {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                model.music.next()
                            }
                            totalX > horizThresholdPx -> {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                model.music.previous()
                            }
                        }
                        scope.launch {
                            dragX.animateTo(0f, spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessMediumLow))
                        }
                        if (!dismissed) {
                            scope.launch {
                                dragY.animateTo(0f, spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessMediumLow))
                            }
                        }
                    },
                    onDragCancel = {
                        scope.launch { dragX.animateTo(0f) }
                        scope.launch { dragY.animateTo(0f) }
                    },
                ) { change, dragAmount ->
                    totalX += dragAmount.x
                    totalY += dragAmount.y
                    if (abs(totalX) >= abs(totalY)) {
                        change.consume()
                        scope.launch { dragX.snapTo(totalX.coerceIn(-maxDragPx, maxDragPx)) }
                    } else if (totalY > 0f) {
                        change.consume()
                        scope.launch { dragY.snapTo(totalY.coerceIn(0f, maxDragPx)) }
                    } else if (totalY < 0f) {
                        change.consume()
                    }
                }
            }
            .clickable(onClick = onOpenFull),
    ) {
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(start = 10.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AlbumSleeve(
                hue = track.hue,
                seed = track.seed,
                monogramText = track.monogramText,
                artist = track.artist,
                albumName = track.album.ifBlank { track.title },
                artUrl = track.artUrl.takeIf { it.isNotBlank() },
                cornerRadius = 8.dp,
                fontSize = 11.sp,
                modifier = Modifier.size(34.dp),
            )
            Spacer(Modifier.width(9.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = track.title,
                    color = Ink,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val sub = when {
                    state.pausedForVideo -> "Paused for video"
                    track.artist.isNotBlank() -> track.artist
                    else -> track.album
                }
                if (sub.isNotBlank()) {
                    Text(
                        text = sub,
                        color = if (state.pausedForVideo) Warn else Dim,
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (state.buffering && state.playing) {
                Box(Modifier.size(34.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(16.dp), color = Pearl, strokeWidth = 2.dp)
                }
            } else {
                CompactCinemaIcon(
                    icon = if (state.playing) PauseIcon else PlayIcon,
                    description = if (state.playing) "Pause" else "Play",
                    tint = Pearl,
                    size = 34.dp,
                    iconSize = 20.dp,
                    onClick = { model.music.togglePlayPause() },
                )
            }
            CompactCinemaIcon(
                icon = CloseIcon,
                description = "Stop and close music",
                tint = Dim,
                size = 30.dp,
                iconSize = 18.dp,
                onClick = {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    model.music.stopMusic()
                },
            )
        }
        if (showBottomBar) {
            LinearProgressIndicator(
                progress = { progress },
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .height(2.dp),
                color = BrandHover,
                trackColor = Color.Transparent,
            )
        }
    }
}

@Composable
private fun FusedIslandCastStrip(
    model: AppModel,
    modifier: Modifier = Modifier,
) {
    val cast by model.cast.collectAsState()
    val castReconnecting by model.castReconnecting.collectAsState()
    val lastCastSession by model.lastCastSession.collectAsState()
    val ccStatus by model.chromecastStatus.collectAsState()
    val haptics = LocalHapticFeedback.current

    val isCc = cast.session == null && ccStatus.active
    val reconnecting = !isCc && cast.session == null && castReconnecting
    val session = if (isCc) null else (cast.session ?: lastCastSession.takeIf { reconnecting })
    if (!isCc && session == null) return

    val receiverName = if (isCc) {
        ccStatus.device?.name.orEmpty().ifBlank { "Chromecast" }
    } else {
        session?.receiverName.orEmpty().ifBlank { "TV" }
    }
    val title = if (isCc) {
        ccStatus.title.ifBlank { receiverName }
    } else {
        session?.state?.entry?.title?.ifBlank { receiverName } ?: receiverName
    }
    val playing = if (isCc) {
        ccStatus.playerState.equals("PLAYING", ignoreCase = true) ||
            ccStatus.playerState.equals("BUFFERING", ignoreCase = true)
    } else {
        session?.state?.playing == true
    }
    val subtitle = when {
        reconnecting -> "Reconnecting…"
        playing -> "Casting to $receiverName"
        else -> "Paused on $receiverName"
    }
    val badgeTint = if (reconnecting) Warn else Accent

    Row(
        modifier = modifier
            .clickable { model.openCastSheet() }
            .padding(start = 10.dp, end = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(badgeTint.copy(alpha = 0.16f)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = if (isCc) CastIcon else TvIcon,
                contentDescription = null,
                tint = badgeTint,
                modifier = Modifier.size(18.dp),
            )
        }
        Spacer(Modifier.width(9.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                color = Ink,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                color = badgeTint,
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        CompactCinemaIcon(
            icon = if (playing) PauseIcon else PlayIcon,
            description = if (playing) "Pause" else "Play",
            tint = Pearl,
            size = 34.dp,
            iconSize = 20.dp,
            onClick = {
                if (isCc) {
                    model.controlChromecast(if (playing) "pause" else "play")
                } else {
                    model.sendCastControl(JSONObject().put("action", "togglePlay"))
                }
            },
        )
        CompactCinemaIcon(
            icon = CloseIcon,
            description = "Stop casting",
            tint = Dim,
            size = 30.dp,
            iconSize = 18.dp,
            onClick = {
                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                if (isCc) model.stopChromecast() else model.stopCasting()
            },
        )
    }
}
