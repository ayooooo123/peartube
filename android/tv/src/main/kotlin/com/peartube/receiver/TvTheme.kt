package com.peartube.receiver

import android.view.KeyEvent
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.platform.InterceptPlatformTextInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.PlatformTextInputInterceptor
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// BEGIN GENERATED TOKENS — do not edit by hand; run `node scripts/gen-tokens.mjs`
val TvBg = Color(0xFF06070A)
val TvSurface = Color(0xFF11141C)
// Cards sit on TvBg, so TvCard takes the raised tone and stays distinct from TvSurface.
val TvCard = Color(0xFF1C2030)
val TvCardElevated = Color(0xFF1C2030)
val TvLine = Color(0xFF222634)
val TvInk = Color(0xFFF4F5F7)
val TvDim = Color(0xFF959CB0)
val TvPearl = Color(0xFFEAE6DD)
val TvPearlInk = Color(0xFF0B0C10)
val TvBrand = Color(0xFF9B7BFF)
val TvBrandHover = Color(0xFFB096FF)
val TvBrandRing = Color(0xFFC2ADFF)
val TvBrandOn = Color(0xFF0B0C10)
val TvAccent = Color(0xFF45D08A)
val TvWarn = Color(0xFFE8B45C)
val TvDanger = Color(0xFFFF7D7D)
val TvDivider = Color(0x1AF4F5F7) // rgba(244,245,247,.10)
val TvFieldEdge = Color(0xFF666C80)
val TvArtEdge = Color(0x2E8C91A0) // rgba(140,145,160,.18)
val TvFloatEdge = Color(0x1FFFFFFF) // rgba(255,255,255,.12)
val TvOverVideoEdge = Color(0x33FFFFFF) // rgba(255,255,255,.20)
val TvStrokeHairline = 1.dp
val TvStrokeFocus = 2.dp
val TvStrokeTvFocus = 4.dp
val TvSourceYoutube = Color(0xFFE05252)
val TvSourceSoundCloud = Color(0xFFFF7A33)
val TvSourceRumble = Color(0xFF7FD14B)
val TvSourceOdysee = Color(0xFFEF1970)
val TvSourcePeerTube = Color(0xFFF1680D)
val TvHeroBottomScrimStops = floatArrayOf(0f, 0.018f, 0.048f, 0.09f, 0.139f, 0.198f, 0.27f, 0.35f, 0.435f, 0.53f, 0.66f, 0.81f, 1f)
val TvHeroBottomScrimAlphas = floatArrayOf(0f, 0.002f, 0.008f, 0.021f, 0.042f, 0.075f, 0.126f, 0.194f, 0.278f, 0.382f, 0.541f, 0.738f, 1f)

object TvContractIds {
    const val navHome = "nav.home"
    const val navWatch = "nav.watch"
    const val navListen = "nav.listen"
    const val navSearch = "nav.search"
    const val navMenu = "nav.menu"
    const val searchField = "search.field"
    const val librarySettings = "library.settings"
    const val libraryHood = "library.hood"
    const val libraryShuffleAll = "library.shuffleAll"
    const val filtersAll = "filters.all"
    const val filtersMovies = "filters.movies"
    const val filtersSeries = "filters.series"
    const val filtersClips = "filters.clips"
    const val playerSurface = "player.surface"
    const val playerPause = "player.pause"
    const val playerBack = "player.back"
    const val playerClock = "player.clock"
    const val playerCast = "player.cast"
    const val castRemote = "cast.remote"
    const val settingsClose = "settings.close"
    const val settingsSave = "settings.save"
    const val settingsCacheMaxGb = "settings.cacheMaxGb"
    const val settingsRelayMode = "settings.relayMode"
}
// END GENERATED TOKENS

val TvMuted = Color(0xFF667085)
val TvBrandSoft = Color(0xFF2A1C46)
val TvAccentSoft = Color(0xFF143523)
val TvWarnSoft = Color(0xFF3A2C10)
val TvDangerSoft = Color(0xFF3B161B)
val TvInfo = Color(0xFF60A5FA)
val TvInfoSoft = Color(0xFF162844)
val TvWhite = Color(0xFFFFFFFF)
val TvBlack = Color(0xFF000000)

fun tvSourceAccentColor(source: String): Color = when (source.trim().lowercase()) {
    "youtube" -> TvSourceYoutube
    "soundcloud" -> TvSourceSoundCloud
    "rumble" -> TvSourceRumble
    "odysee" -> TvSourceOdysee
    "peertube" -> TvSourcePeerTube
    else -> TvBrand
}

fun tvSourceDisplayLabel(source: String): String = when (source.trim().lowercase()) {
    "youtube" -> "YouTube"
    "soundcloud" -> "SoundCloud"
    "rumble" -> "Rumble"
    "odysee" -> "Odysee"
    "peertube" -> "PeerTube"
    else -> source.trim().replaceFirstChar { it.uppercase() }.ifBlank { "Video" }
}

val TvPlayerScrim = Brush.verticalGradient(
    0f to TvBlack.copy(alpha = 0.82f),
    0.26f to Color.Transparent,
    0.62f to Color.Transparent,
    1f to TvBlack.copy(alpha = 0.92f),
)

val TvHeroScrim = Brush.horizontalGradient(
    0f to TvBg.copy(alpha = 0.84f),
    0.26f to TvBg.copy(alpha = 0.56f),
    0.48f to TvBg.copy(alpha = 0.12f),
    0.68f to Color.Transparent,
)

val TvTopScrim = Brush.verticalGradient(
    0f to TvBg.copy(alpha = 0.62f),
    0.16f to Color.Transparent,
)

fun Modifier.tvPanel(
    shape: Shape = RoundedCornerShape(18.dp),
    level: Color = TvCardElevated,
): Modifier = this
    .clip(shape)
    .background(level)

fun Modifier.tvOpticalFrame(shape: Shape = RoundedCornerShape(12.dp)): Modifier =
    this.border(
        width = TvStrokeHairline,
        color = TvArtEdge,
        shape = shape,
    )

fun Modifier.ditheredCubicScrim(
    baseColor: Color = TvBg,
    maxAlpha: Float = 1f,
): Modifier = drawWithCache {
    val colors = IntArray(TvHeroBottomScrimAlphas.size) { i ->
        baseColor.copy(alpha = TvHeroBottomScrimAlphas[i] * maxAlpha).toArgb()
    }
    val paint = android.graphics.Paint(android.graphics.Paint.DITHER_FLAG).apply {
        isDither = true
        isAntiAlias = true
        shader = android.graphics.LinearGradient(
            0f,
            0f,
            0f,
            size.height,
            colors,
            TvHeroBottomScrimStops,
            android.graphics.Shader.TileMode.CLAMP,
        )
    }
    onDrawBehind {
        drawContext.canvas.nativeCanvas.drawRect(0f, 0f, size.width, size.height, paint)
    }
}

private val TvSleeveColors = listOf(
    Color(0xFF2B2248),
    Color(0xFF1E324B),
    Color(0xFF1B3A36),
    Color(0xFF3D2532),
    Color(0xFF2F2D4A),
    Color(0xFF3B3022),
)

fun tvSleeveColor(seed: Long): Color {
    val idx = ((seed % TvSleeveColors.size) + TvSleeveColors.size).toInt() % TvSleeveColors.size
    return TvSleeveColors[idx]
}

fun isTvSelectKeyCode(keyCode: Int): Boolean =
    keyCode == KeyEvent.KEYCODE_DPAD_CENTER ||
        keyCode == KeyEvent.KEYCODE_ENTER ||
        keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER ||
        keyCode == KeyEvent.KEYCODE_BUTTON_A

private class TvKeyPressState {
    var downAtMs: Long = 0L
    var longPressFired: Boolean = false
}

@OptIn(ExperimentalFoundationApi::class)
fun Modifier.tvClickable(
    enabled: Boolean = true,
    // Busy: the control's action runs. The control keeps the focus and drops presses. A disabled clickable cannot hold
    // the focus, so a focused control that turned disabled would drop it, and the remote's keys would reach no control.
    busy: Boolean = false,
    onFocused: (() -> Unit)? = null,
    onFocusChange: (Boolean) -> Unit = {},
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
): Modifier = composed {
    val press = remember { TvKeyPressState() }
    val click = if (busy) ({}) else onClick
    val longClick = if (busy && onLongClick != null) ({}) else onLongClick
    val base = this
        .onFocusChanged { state ->
            val focused = state.isFocused || state.hasFocus
            onFocusChange(focused)
            if (focused) onFocused?.invoke()
        }
        .onPreviewKeyEvent { ev ->
            if (!enabled) return@onPreviewKeyEvent false
            val code = ev.nativeKeyEvent.keyCode
            if (longClick != null && code == KeyEvent.KEYCODE_MENU) {
                if (ev.type == KeyEventType.KeyDown && ev.nativeKeyEvent.repeatCount == 0) {
                    longClick()
                }
                return@onPreviewKeyEvent true
            }
            if (!isTvSelectKeyCode(code)) {
                return@onPreviewKeyEvent false
            }
            if (longClick == null) {
                when (ev.type) {
                    KeyEventType.KeyDown -> {
                        if (ev.nativeKeyEvent.repeatCount == 0) {
                            click()
                        }
                        true
                    }
                    KeyEventType.KeyUp -> true
                    else -> false
                }
            } else {
                when (ev.type) {
                    KeyEventType.KeyDown -> {
                        if (ev.nativeKeyEvent.repeatCount == 0) {
                            press.downAtMs = ev.nativeKeyEvent.eventTime
                            press.longPressFired = false
                        } else if (!press.longPressFired && (
                                ev.nativeKeyEvent.isLongPress ||
                                    (press.downAtMs > 0L && ev.nativeKeyEvent.eventTime - press.downAtMs >= 450L) ||
                                    ev.nativeKeyEvent.repeatCount >= 5
                                )
                        ) {
                            press.longPressFired = true
                            longClick()
                        }
                        true
                    }
                    KeyEventType.KeyUp -> {
                        val wasLong = press.longPressFired
                        val heldMs = if (press.downAtMs > 0L) ev.nativeKeyEvent.eventTime - press.downAtMs else 0L
                        press.downAtMs = 0L
                        press.longPressFired = false
                        if (!wasLong) {
                            if (heldMs >= 500L) {
                                longClick()
                            } else {
                                click()
                            }
                        }
                        true
                    }
                    else -> false
                }
            }
        }
    if (longClick != null) {
        base.combinedClickable(
            enabled = enabled,
            onClick = click,
            onLongClick = longClick,
        )
    } else {
        base.clickable(enabled = enabled, onClick = click)
    }
}

@Composable
fun TvFocusButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    primary: Boolean = false,
    accent: Color = TvInk,
    enabled: Boolean = true,
    busy: Boolean = false,
    onFocused: (() -> Unit)? = null,
) {
    var focused by remember { mutableStateOf(false) }
    val bg by animateColorAsState(
        when {
            !enabled -> TvSurface.copy(alpha = 0.55f)
            focused -> TvPearl
            primary -> TvPearl.copy(alpha = 0.90f)
            else -> TvSurface.copy(alpha = 0.78f)
        },
        label = "tvBtnBg",
    )
    val border by animateColorAsState(
        when {
            focused -> TvWhite
            else -> Color.Transparent
        },
        label = "tvBtnBorder",
    )
    Row(
        modifier = modifier
            .graphicsLayer {
                val s = if (focused) 1.04f else 1f
                scaleX = s
                scaleY = s
            }
            .clip(CircleShape)
            .background(bg)
            .border(TvStrokeFocus, border, CircleShape)
            .tvClickable(
                enabled = enabled,
                busy = busy,
                onFocused = onFocused,
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 20.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
        if (busy) {
            CircularProgressIndicator(
                color = if (primary || focused) TvPearlInk else accent,
                strokeWidth = 2.dp,
                modifier = Modifier.size(16.dp),
            )
        }
        Text(
            text = label,
            color = when {
                !enabled -> TvMuted
                focused || primary -> TvPearlInk
                else -> accent
            },
            fontSize = 15.sp,
            fontWeight = if (primary) FontWeight.Bold else FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
fun TvFilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    badgeDot: Boolean = false,
    restColor: Color = TvSurface.copy(alpha = 0.82f),
) {
    var focused by remember { mutableStateOf(false) }
    val bg by animateColorAsState(
        when {
            focused -> TvPearl
            selected -> TvWhite.copy(alpha = 0.14f)
            else -> restColor
        },
        label = "tvChipBg",
    )
    val border by animateColorAsState(
        when {
            focused -> TvWhite
            selected -> TvBrandRing.copy(alpha = 0.65f)
            else -> Color.Transparent
        },
        label = "tvChipBorder",
    )
    Row(
        modifier = modifier
            .graphicsLayer {
                val s = if (focused) 1.04f else 1f
                scaleX = s
                scaleY = s
            }
            .clip(CircleShape)
            .background(bg)
            .border(if (focused) TvStrokeFocus else TvStrokeHairline, border, CircleShape)
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (badgeDot) {
            Box(Modifier.size(7.dp).clip(CircleShape).background(if (focused) TvPearlInk else TvBrandHover))
        }
        Text(
            text = label,
            color = when {
                focused -> TvPearlInk
                selected -> TvWhite
                else -> TvDim
            },
            fontSize = 15.sp,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
fun TvFocusableCard(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    padding: Dp = 14.dp,
    shapeRadius: Dp = 14.dp,
    containerColor: Color = TvCardElevated,
    content: @Composable BoxScope.() -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(shapeRadius)
    Box(
        modifier = modifier
            .graphicsLayer {
                val s = if (focused) 1.02f else 1f
                scaleX = s
                scaleY = s
            }
            .tvPanel(shape, if (focused) TvCardElevated else containerColor)
            .border(
                width = if (focused) TvStrokeFocus else 0.dp,
                color = if (focused) TvPearl.copy(alpha = 0.90f) else Color.Transparent,
                shape = shape,
            )
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(padding),
        content = content,
    )
}

@Composable
fun TvBadge(
    text: String,
    color: Color = TvInk,
    background: Color = TvSurface,
    modifier: Modifier = Modifier,
    fontSize: TextUnit = 11.sp,
) {
    Text(
        text = text,
        color = color,
        fontSize = fontSize,
        fontWeight = FontWeight.SemiBold,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .clip(RoundedCornerShape(6.dp))
            .background(background)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    )
}

private class TvTextFieldIme {
    /** A pointer press on the unfocused field: the focus it causes keeps the IME. */
    var tapFocusing = false

    /** The next input session keeps the IME that it shows: set by a click or a focusing tap. */
    var showOnStart = false
}

/**
 * The one text field for every TV screen. The field is always editable, so a hardware keyboard
 * types into it as soon as it has focus. Only the soft keyboard is gated:
 * - D-pad or programmatic focus does not show it. On focus the field starts an input session,
 *   which asks to show the IME. The interceptor queues a hide right after that request, in the
 *   same step, unless a click or a tap came first. No hide waits on a dispatcher, so none can
 *   arrive late.
 * - A click (D-pad center, Enter, or gamepad A from a remote or hardware keyboard) shows it.
 *   This also reopens it after Back closed it. The click never submits.
 * - Submit is a separate step: the IME action (Search, Done, Go).
 * - Leaving the field ends the input session, which hides the IME.
 * A pointer tap that focuses the field keeps the IME, like a tap on a phone.
 */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun TvTextField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    secret: Boolean = false,
    singleLine: Boolean = true,
    imeAction: ImeAction = ImeAction.Done,
    keyboardType: KeyboardType = KeyboardType.Text,
    onSubmit: (() -> Unit)? = null,
) {
    var focused by remember { mutableStateOf(false) }
    val ime = remember { TvTextFieldIme() }
    val keyboardController = LocalSoftwareKeyboardController.current
    val sessionGate = remember(keyboardController) {
        PlatformTextInputInterceptor { request, nextHandler ->
            coroutineScope {
                // Undispatched: the upstream session queues its show before it first suspends.
                launch(start = CoroutineStart.UNDISPATCHED) { nextHandler.startInputMethod(request) }
                if (!ime.showOnStart) keyboardController?.hide()
                awaitCancellation()
            }
        }
    }
    val focusManager = LocalFocusManager.current
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(14.dp))
            .background(if (focused) TvCardElevated else TvSurface)
            .border(
                width = if (focused) TvStrokeFocus else TvStrokeHairline,
                color = if (focused) TvPearl else TvFieldEdge,
                shape = RoundedCornerShape(14.dp),
            )
            .pointerInput(Unit) {
                awaitPointerEventScope {
                    while (true) {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        if (event.type == PointerEventType.Press && !focused) ime.tapFocusing = true
                    }
                }
            }
            .pointerInput(Unit) {
                awaitPointerEventScope {
                    while (true) {
                        // Final pass: the inner field has handled this event. A gesture that ended
                        // (released or canceled) without focusing the field gives up the tap.
                        val event = awaitPointerEvent(PointerEventPass.Final)
                        if (event.changes.none { it.pressed }) ime.tapFocusing = false
                    }
                }
            }
            .onFocusChanged {
                val gained = it.hasFocus && !focused
                val lost = !it.hasFocus && focused
                focused = it.hasFocus
                if (lost) {
                    ime.showOnStart = false
                    ime.tapFocusing = false
                }
                if (gained) {
                    // A click may come before this callback; do not clear the showOnStart it set.
                    if (ime.tapFocusing) ime.showOnStart = true
                    ime.tapFocusing = false
                }
            }
            .onPreviewKeyEvent { ev ->
                val native = ev.nativeKeyEvent
                // Keys that the soft keyboard sends (its Enter, its letters) belong to the field.
                if (native.flags and KeyEvent.FLAG_SOFT_KEYBOARD != 0) return@onPreviewKeyEvent false
                if (isTvSelectKeyCode(native.keyCode)) {
                    // Consume down and up, so no Enter reaches the field's IME action.
                    if (ev.type == KeyEventType.KeyDown) {
                        ime.showOnStart = true
                        keyboardController?.show()
                    }
                    return@onPreviewKeyEvent true
                }
                if (ev.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                when (native.keyCode) {
                    KeyEvent.KEYCODE_DPAD_DOWN -> {
                        focusManager.moveFocus(FocusDirection.Down)
                        true
                    }
                    KeyEvent.KEYCODE_DPAD_UP -> {
                        focusManager.moveFocus(FocusDirection.Up)
                        true
                    }
                    else -> false
                }
            }
            .padding(horizontal = 18.dp, vertical = 14.dp),
    ) {
        if (value.isEmpty()) {
            Text(
                text = placeholder,
                color = TvDim.copy(alpha = 0.72f),
                fontSize = 15.sp,
                maxLines = if (singleLine) 1 else 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        InterceptPlatformTextInput(sessionGate) {
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = singleLine,
                textStyle = TextStyle(color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.Medium),
                cursorBrush = SolidColor(TvBrandHover),
                visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
                keyboardOptions = KeyboardOptions(imeAction = imeAction, keyboardType = keyboardType),
                keyboardActions = KeyboardActions(
                    onSearch = {
                        keyboardController?.hide()
                        onSubmit?.invoke()
                    },
                    onDone = {
                        keyboardController?.hide()
                        onSubmit?.invoke()
                    },
                    onGo = {
                        keyboardController?.hide()
                        onSubmit?.invoke()
                    },
                ),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
fun TvSwitchRow(
    title: String,
    subtitle: String? = null,
    checked: Boolean,
    onToggle: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    containerColor: Color = TvSurface,
) {
    var focused by remember { mutableStateOf(false) }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .tvPanel(RoundedCornerShape(14.dp), if (focused) TvCardElevated else containerColor)
            .border(
                width = if (focused) TvStrokeFocus else 0.dp,
                color = if (focused) TvPearl else Color.Transparent,
                shape = RoundedCornerShape(14.dp),
            )
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = { onToggle(!checked) },
            )
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = if (focused) TvWhite else TvInk, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, color = TvDim, fontSize = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        // Clean Apple TV / Wholphin pill toggle switch
        Box(
            modifier = Modifier
                .width(46.dp)
                .height(26.dp)
                .clip(CircleShape)
                .background(if (checked) TvBrand else TvLine)
                .padding(3.dp),
            contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart,
        ) {
            Box(
                modifier = Modifier
                    .size(20.dp)
                    .clip(CircleShape)
                    // The checked knob is content on the brand track: white is 3.15:1 there, TvBrandOn 6.21:1.
                    .background(if (checked) TvBrandOn else TvWhite),
            )
        }
    }
}

@Composable
fun TvSectionHeader(
    title: String,
    subtitle: String? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    Row(
        Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(title, color = TvInk, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, color = TvDim, fontSize = 15.sp)
            }
        }
        if (trailing != null) {
            Spacer(Modifier.width(12.dp))
            trailing()
        }
    }
}

@Composable
fun TvModalOverlay(
    title: String,
    subtitle: String? = null,
    onDismiss: () -> Unit,
    maxWidth: Dp = 760.dp,
    autoFocusClose: Boolean = true,
    headerAction: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val closeFocus = remember { FocusRequester() }
    LaunchedEffect(autoFocusClose) {
        if (autoFocusClose) {
            delay(60)
            closeFocus.tryRequestFocus()
        }
    }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(TvBlack.copy(alpha = 0.82f))
                .pointerInput(Unit) { detectTapGestures { onDismiss() } }
                .padding(32.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = maxWidth)
                    .fillMaxWidth(0.92f)
                    .heightIn(max = 620.dp)
                    .tvPanel(RoundedCornerShape(22.dp), TvCardElevated)
                    .pointerInput(Unit) { detectTapGestures { } }
                    .padding(28.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(title, color = TvInk, fontSize = 22.sp, fontWeight = FontWeight.Bold)
                        if (!subtitle.isNullOrBlank()) {
                            Text(subtitle, color = TvDim, fontSize = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        headerAction?.invoke()
                        TvFocusButton(
                            label = "Close",
                            onClick = onDismiss,
                            modifier = Modifier.focusRequester(closeFocus),
                        )
                    }
                }
                content()
            }
        }
    }
}

@Composable
fun TvBanner(
    text: String,
    isError: Boolean = false,
    onDismiss: (() -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .tvPanel(
                RoundedCornerShape(14.dp),
                if (isError) TvDangerSoft.copy(alpha = 0.94f) else TvCardElevated.copy(alpha = 0.96f),
            )
            .border(
                width = if (isError) TvStrokeHairline else 0.dp,
                color = if (isError) TvDanger.copy(alpha = 0.45f) else Color.Transparent,
                shape = RoundedCornerShape(14.dp),
            )
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = text,
            color = if (isError) TvDanger else TvInk,
            fontSize = 14.sp,
            modifier = Modifier.weight(1f),
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        if (onDismiss != null) {
            Spacer(Modifier.width(12.dp))
            TvFocusButton(label = "Dismiss", onClick = onDismiss)
        }
    }
}

internal fun FocusRequester.tryRequestFocus(): Boolean = runCatching { requestFocus() }.isSuccess

@Composable
internal fun TvDelayedFocus(
    vararg keys: Any?,
    target: FocusRequester,
    delayMs: Long = 80L,
    enabled: Boolean = true,
) {
    LaunchedEffect(*keys) {
        if (enabled) {
            delay(delayMs)
            target.tryRequestFocus()
        }
    }
}

@Composable
internal fun TvCardSection(
    modifier: Modifier = Modifier,
    padding: Dp = 18.dp,
    spacing: Dp = 12.dp,
    cornerRadius: Dp = 18.dp,
    level: Color = TvCardElevated,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .tvPanel(RoundedCornerShape(cornerRadius), level)
            .padding(padding),
        verticalArrangement = Arrangement.spacedBy(spacing),
        content = content,
    )
}

@Composable
internal fun TvActionListRow(
    title: String,
    subtitle: String,
    modifier: Modifier = Modifier,
    containerColor: Color = TvSurface,
    cornerRadius: Dp = 12.dp,
    padding: Dp = 12.dp,
    titleColor: Color = TvInk,
    titleSize: TextUnit = 15.sp,
    subtitleColor: Color = TvDim,
    subtitleSize: TextUnit = 12.sp,
    actions: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .tvPanel(RoundedCornerShape(cornerRadius), containerColor)
            .padding(padding),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = titleColor, fontSize = titleSize, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (subtitle.isNotBlank()) {
                Text(subtitle, color = subtitleColor, fontSize = subtitleSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        actions()
    }
}
