package com.peartube.receiver

import android.view.KeyEvent
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.delay

val TvBg = Color(0xFF0A0C10)
val TvSurface = Color(0xFF10141D)
val TvCard = Color(0xFF151A25)
val TvCardElevated = Color(0xFF1E2535)
val TvLine = Color(0xFF262E40)
val TvInk = Color(0xFFF3F5FA)
val TvDim = Color(0xFF939DB2)
val TvMuted = Color(0xFF667085)
val TvBrand = Color(0xFF9147FF)
val TvBrandSoft = Color(0xFF2A1C46)
val TvAccent = Color(0xFF4ADE80)
val TvAccentSoft = Color(0xFF143523)
val TvWarn = Color(0xFFFBBF24)
val TvWarnSoft = Color(0xFF3A2C10)
val TvDanger = Color(0xFFFF6B6B)
val TvDangerSoft = Color(0xFF3B161B)
val TvInfo = Color(0xFF60A5FA)
val TvInfoSoft = Color(0xFF162844)
val TvWhite = Color(0xFFFFFFFF)
val TvBlack = Color(0xFF000000)

val TvSourceYoutube = Color(0xFFE05252)
val TvSourceSoundCloud = Color(0xFFFF7A33)
val TvSourceRumble = Color(0xFF7FD14B)
val TvSourceOdysee = Color(0xFFEF1970)
val TvSourcePeerTube = Color(0xFFF1680D)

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
    0f to TvBg.copy(alpha = 0.96f),
    0.55f to TvBg.copy(alpha = 0.78f),
    1f to TvBg.copy(alpha = 0.35f),
)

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

fun Modifier.tvClickable(
    enabled: Boolean = true,
    onFocused: (() -> Unit)? = null,
    onFocusChange: (Boolean) -> Unit = {},
    onClick: () -> Unit,
): Modifier = this
    .onFocusChanged { state ->
        val focused = state.isFocused || state.hasFocus
        onFocusChange(focused)
        if (focused) onFocused?.invoke()
    }
    .onPreviewKeyEvent { ev ->
        if (!enabled || !isTvSelectKeyCode(ev.nativeKeyEvent.keyCode)) {
            return@onPreviewKeyEvent false
        }
        when (ev.type) {
            KeyEventType.KeyDown -> {
                if (ev.nativeKeyEvent.repeatCount == 0) {
                    onClick()
                }
                true
            }
            KeyEventType.KeyUp -> true
            else -> false
        }
    }
    .focusable(enabled = enabled)
    .clickable(enabled = enabled, onClick = onClick)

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
            !enabled -> TvCard
            focused && primary -> TvBrand
            focused -> TvCardElevated
            primary -> TvBrand.copy(alpha = 0.86f)
            else -> TvCard
        },
        label = "tvBtnBg",
    )
    val border by animateColorAsState(
        when {
            focused -> TvAccent
            primary -> TvBrand
            else -> TvLine
        },
        label = "tvBtnBorder",
    )
    Row(
        modifier = modifier
            .scale(if (focused) 1.04f else 1f)
            .clip(RoundedCornerShape(14.dp))
            .background(bg)
            .border(if (focused) 3.dp else 1.dp, border, RoundedCornerShape(14.dp))
            .tvClickable(
                enabled = enabled && !busy,
                onFocused = onFocused,
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 18.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
        if (busy) {
            CircularProgressIndicator(
                color = if (primary) TvWhite else accent,
                strokeWidth = 2.dp,
                modifier = Modifier.size(16.dp),
            )
        }
        Text(
            text = label,
            color = when {
                !enabled -> TvMuted
                focused || primary -> TvWhite
                else -> accent
            },
            fontSize = 15.sp,
            fontWeight = if (focused || primary) FontWeight.Bold else FontWeight.SemiBold,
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
) {
    var focused by remember { mutableStateOf(false) }
    val bg = when {
        focused && selected -> TvBrand
        focused -> TvCardElevated
        selected -> TvBrandSoft
        else -> TvCard
    }
    val border = when {
        focused -> TvAccent
        selected -> TvBrand
        else -> TvLine
    }
    Row(
        modifier = modifier
            .scale(if (focused) 1.05f else 1f)
            .clip(RoundedCornerShape(999.dp))
            .background(bg)
            .border(if (focused) 3.dp else 1.dp, border, RoundedCornerShape(999.dp))
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 16.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (badgeDot) {
            Box(Modifier.size(8.dp).clip(CircleShape).background(TvAccent))
        }
        Text(
            text = label,
            color = if (focused || selected) TvWhite else TvDim,
            fontSize = 14.sp,
            fontWeight = if (focused || selected) FontWeight.Bold else FontWeight.Medium,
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
    shapeRadius: Dp = 16.dp,
    content: @Composable BoxScope.() -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(shapeRadius)
    Box(
        modifier = modifier
            .scale(if (focused) 1.03f else 1f)
            .clip(shape)
            .background(if (focused) TvCardElevated else TvCard)
            .border(if (focused) 3.dp else 1.dp, if (focused) TvAccent else TvLine, shape)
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
    color: Color = TvAccent,
    background: Color = TvAccentSoft,
    modifier: Modifier = Modifier,
) {
    Text(
        text = text,
        color = color,
        fontSize = 11.sp,
        fontWeight = FontWeight.Bold,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .clip(RoundedCornerShape(999.dp))
            .background(background)
            .border(1.dp, color.copy(alpha = 0.45f), RoundedCornerShape(999.dp))
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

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
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .background(if (focused) TvCardElevated else TvSurface)
            .border(if (focused) 3.dp else 1.dp, if (focused) TvAccent else TvLine, RoundedCornerShape(12.dp))
            .onFocusChanged { focused = it.hasFocus }
            .onPreviewKeyEvent { ev ->
                if (ev.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                when (ev.nativeKeyEvent.keyCode) {
                    KeyEvent.KEYCODE_DPAD_CENTER -> {
                        keyboardController?.show()
                        false
                    }
                    KeyEvent.KEYCODE_DPAD_DOWN -> {
                        focusManager.moveFocus(FocusDirection.Down)
                        true
                    }
                    KeyEvent.KEYCODE_DPAD_UP -> {
                        focusManager.moveFocus(FocusDirection.Up)
                        true
                    }
                    KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                        if (singleLine && onSubmit != null && value.isNotBlank()) {
                            keyboardController?.hide()
                            onSubmit()
                            true
                        } else {
                            false
                        }
                    }
                    else -> false
                }
            }
            .padding(horizontal = 16.dp, vertical = 13.dp),
    ) {
        if (value.isEmpty()) {
            Text(
                text = placeholder,
                color = TvMuted,
                fontSize = 15.sp,
                maxLines = if (singleLine) 1 else 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            singleLine = singleLine,
            textStyle = TextStyle(color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.Medium),
            cursorBrush = SolidColor(TvAccent),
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

@Composable
fun TvSwitchRow(
    title: String,
    subtitle: String? = null,
    checked: Boolean,
    onToggle: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    var focused by remember { mutableStateOf(false) }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(if (focused) TvCardElevated else TvCard)
            .border(if (focused) 3.dp else 1.dp, if (focused) TvAccent else TvLine, RoundedCornerShape(14.dp))
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = { onToggle(!checked) },
            )
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, color = TvDim, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        TvBadge(
            text = if (checked) "ON" else "OFF",
            color = if (checked) TvAccent else TvDim,
            background = if (checked) TvAccentSoft else TvSurface,
        )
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
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = TvInk, fontSize = 20.sp, fontWeight = FontWeight.Bold)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, color = TvDim, fontSize = 13.sp)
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
            runCatching { closeFocus.requestFocus() }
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
                .background(TvBlack.copy(alpha = 0.78f))
                .pointerInput(Unit) { detectTapGestures { onDismiss() } }
                .padding(32.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = maxWidth)
                    .fillMaxWidth(0.92f)
                    .heightIn(max = 620.dp)
                    .clip(RoundedCornerShape(24.dp))
                    .background(TvCard)
                    .border(1.5.dp, TvLine, RoundedCornerShape(24.dp))
                    .pointerInput(Unit) { detectTapGestures { } }
                    .padding(26.dp),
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
                            Text(subtitle, color = TvDim, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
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
            .clip(RoundedCornerShape(14.dp))
            .background(if (isError) TvDangerSoft else TvInfoSoft)
            .border(1.dp, (if (isError) TvDanger else TvInfo).copy(alpha = 0.55f), RoundedCornerShape(14.dp))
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
