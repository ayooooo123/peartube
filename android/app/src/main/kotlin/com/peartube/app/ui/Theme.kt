package com.peartube.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// LUMEN Cinema v2 Obsidian & Pearl palette tokens
// BEGIN GENERATED TOKENS — do not edit by hand; run `node scripts/gen-tokens.mjs`
val Bg = Color(0xFF06070A)
val CardBg = Color(0xFF11141C)
val CardElevated = Color(0xFF1C2030)
val Pearl = Color(0xFFEAE6DD)
val PearlInk = Color(0xFF0B0C10)
val Line = Color(0xFF222634)
val Ink = Color(0xFFF4F5F7)
val Dim = Color(0xFF959CB0)
val Brand = Color(0xFF9B7BFF)
val BrandHover = Color(0xFFB096FF)
val BrandRing = Color(0xFFC2ADFF)
val BrandOn = Color(0xFF0B0C10)
val Accent = Color(0xFF45D08A)
val Warn = Color(0xFFE8B45C)
val Danger = Color(0xFFFF7D7D)
val ListDivider = Color(0x1AF4F5F7) // rgba(244,245,247,.10)
val FieldEdge = Color(0xFF666C80)
val ArtEdge = Color(0x2E8C91A0) // rgba(140,145,160,.18)
val FloatEdge = Color(0x1FFFFFFF) // rgba(255,255,255,.12)
val OverVideoEdge = Color(0x33FFFFFF) // rgba(255,255,255,.20)
val StrokeHairline = 1.dp
val StrokeFocus = 2.dp
val StrokeTvFocus = 4.dp
val HeroPrimaryInk = Color(0xFF0B0C10)
val SourceYoutube = Color(0xFFE05252)
val SourceSoundCloud = Color(0xFFFF7A33)
val SourceRumble = Color(0xFF7FD14B)
val SourceOdysee = Color(0xFFEF1970)
val SourcePeerTube = Color(0xFFF1680D)
val HeroBottomScrimStops = floatArrayOf(0f, 0.018f, 0.048f, 0.09f, 0.139f, 0.198f, 0.27f, 0.35f, 0.435f, 0.53f, 0.66f, 0.81f, 1f)
val HeroBottomScrimAlphas = floatArrayOf(0f, 0.002f, 0.008f, 0.021f, 0.042f, 0.075f, 0.126f, 0.194f, 0.278f, 0.382f, 0.541f, 0.738f, 1f)

object ContractIds {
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

val GlassBg = Color(0xCC12151F)
val GlassBorder = Color(0x24FFFFFF)
val GlassHighlight = Color(0x18FFFFFF)
val FloatingDockBg = Color(0xF211141D)
val FloatingDockBorder = Color(0x2AFFFFFF)
val TopBarScrim = Color(0xB806070A)
val TopBarSolid = Color(0xF506070A)
val TopBarFadeMid = Color(0xCC06070A)
val BottomBarScrim = Color(0xD906070A)
val BottomScrimStrong = Color(0xF006070A)
val AmbientPearlGlow = Color(0x1AEAE6DD)
val AmbientBrandGlow = Color(0x1C9B7BFF)
val AmbientAccentGlow = Color(0x1645D08A)
val PearlHighlight = Color(0xFFFFFDF8)
val PearlMid = Color(0xFFDAD3C5)
val PearlRim = Color(0xFF474B59)
val MiniScrim = Color(0xA606070A)
val MiniButtonBg = Color(0xB312151F)
val OverlayPanelBg = Color(0xF20B0D14)
val OpticalFrameDarkHighlightTop = Color(0x36FFFFFF) // #FFFFFF subtle top light roll-off on OLED
val OpticalFrameDarkHighlightMid = Color(0x24EBEBEB) // #EBEBEB mid roll-off into neutral hairline
val OpticalFrameLightHairline = Color(0x1A0D1016) // rgba(13, 16, 22, 0.10)
val ScrubberTrack = Line
val ScrubberBufferGlow = Color(0x47EAE6DD) // 28% Pearl buffered/cached-ahead glow
val ScrubberBufferEdge = Color(0x70EAE6DD) // subtle luminous weave crest for >=3:1 visibility

val ControlShape = RoundedCornerShape(10.dp)
val HeroButtonShape = RoundedCornerShape(12.dp)
val CardShape = RoundedCornerShape(14.dp)
val PanelShape = RoundedCornerShape(18.dp)
val HeroShape = RoundedCornerShape(22.dp)
val PillShape = RoundedCornerShape(999.dp)

/**
 * Borderless tonal card surface (`design/ui-contract.json` "borders").
 * Cards and panels sitting directly on [Bg] or [CardBg] default to [CardElevated] (1.25:1 on [Bg])
 * with no resting border.
 */
fun Modifier.cardSurface(
    shape: Shape = CardShape,
    level: Color = CardElevated,
): Modifier = this.clip(shape).background(level)

/**
 * Law 1 — Optical Frame: crisp physical 1px bidirectional hairline strictly bound to the artwork rect.
 * Dark OLED uses [ArtEdge] (rgba(140,145,160,0.18)) with a subtle #FFFFFF -> #EBEBEB top highlight roll-off;
 * Light mode uses rgba(13,16,22,0.10) with zero roll-off. Do not use on cards or panels; use [cardSurface].
 */
@Composable
fun Modifier.opticalFrame(
    shape: Shape,
    isDark: Boolean = true,
): Modifier {
    val hairline = (1f / LocalDensity.current.density).dp
    return if (isDark) {
        this.border(
            width = hairline,
            brush = Brush.verticalGradient(
                0.0f to OpticalFrameDarkHighlightTop,
                0.18f to OpticalFrameDarkHighlightMid,
                0.36f to ArtEdge,
                1.0f to ArtEdge,
            ),
            shape = shape,
        )
    } else {
        this.border(
            width = hairline,
            color = OpticalFrameLightHairline,
            shape = shape,
        )
    }
}

fun Modifier.ditheredCubicScrim(
    baseColor: Color = Bg,
    maxAlpha: Float = 1f,
): Modifier = drawWithCache {
    val colors = IntArray(HeroBottomScrimAlphas.size) { i ->
        baseColor.copy(alpha = HeroBottomScrimAlphas[i] * maxAlpha).toArgb()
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
            HeroBottomScrimStops,
            android.graphics.Shader.TileMode.CLAMP,
        )
    }
    onDrawBehind {
        drawContext.canvas.nativeCanvas.drawRect(0f, 0f, size.width, size.height, paint)
    }
}

/**
 * The app's Compose root. It also turns every `testTag` below it (all [ContractIds]) into the
 * Android resource id, so UiAutomator (`By.res("nav.menu")`) and other E2E tools that read the
 * accessibility tree can find the nodes. Dialogs and popups are separate windows and need the
 * same semantics on their own root.
 */
@Composable
fun PearTubeTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = Brand,
            onPrimary = BrandOn,
            background = Bg,
            onBackground = Ink,
            surface = Bg,
            onSurface = Ink,
            surfaceVariant = CardBg,
            onSurfaceVariant = Dim,
            surfaceContainer = CardBg,
            surfaceContainerHigh = CardElevated,
            surfaceContainerHighest = CardElevated,
            outline = Line,
            outlineVariant = Line,
            error = Danger,
        ),
    ) {
        // propagateMinConstraints keeps the window's exact size for the content, as without the Box.
        Box(Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }, propagateMinConstraints = true) {
            content()
        }
    }
}

@Composable
internal fun rememberCopyText(): (String) -> Unit {
    val context = LocalContext.current
    return remember(context) {
        { text ->
            context.getSystemService(ClipboardManager::class.java)
                ?.setPrimaryClip(ClipData.newPlainText("PearTube", text))
        }
    }
}

@Composable
internal fun CinemaIcon(
    icon: ImageVector,
    description: String,
    tint: Color = Dim,
    onClick: () -> Unit,
) {
    IconButton(onClick = onClick, modifier = Modifier.size(44.dp)) {
        Icon(icon, description, tint = tint, modifier = Modifier.size(22.dp))
    }
}

@Composable
internal fun CompactCinemaIcon(
    icon: ImageVector,
    description: String,
    tint: Color = Dim,
    size: Dp = 36.dp,
    iconSize: Dp = 20.dp,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    IconButton(onClick = onClick, modifier = modifier.size(size)) {
        Icon(icon, description, tint = tint, modifier = Modifier.size(iconSize))
    }
}

@Composable
fun fieldColors() = OutlinedTextFieldDefaults.colors(
    focusedTextColor = Ink,
    unfocusedTextColor = Ink,
    focusedContainerColor = CardBg,
    unfocusedContainerColor = CardBg,
    focusedBorderColor = Brand,
    unfocusedBorderColor = FieldEdge,
    focusedPlaceholderColor = Dim,
    unfocusedPlaceholderColor = Dim,
    cursorColor = Brand,
)

/** Primary violet brand button matching sketch .btn.primary. */
@Composable
fun PrimaryBrandButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    enabled: Boolean = true,
) {
    Button(
        onClick = onClick,
        enabled = enabled,
        shape = ControlShape,
        colors = ButtonDefaults.buttonColors(
            containerColor = Brand,
            contentColor = BrandOn,
            disabledContainerColor = CardElevated,
            disabledContentColor = Dim,
        ),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
        modifier = Modifier.defaultMinSize(minHeight = 44.dp).then(modifier),
    ) {
        if (icon != null) {
            Icon(icon, null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
        }
        Text(text, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
    }
}

/** Solid pearl hero primary button. */
@Composable
fun HeroPrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    shape: Shape = HeroButtonShape,
) {
    Button(
        onClick = onClick,
        enabled = enabled,
        shape = shape,
        colors = ButtonDefaults.buttonColors(
            containerColor = Pearl,
            contentColor = PearlInk,
            disabledContainerColor = Pearl.copy(alpha = 0.25f),
            disabledContentColor = Pearl.copy(alpha = 0.6f),
        ),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
        modifier = Modifier.defaultMinSize(minHeight = 44.dp).then(modifier),
    ) {
        if (icon != null) {
            Icon(icon, null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
        }
        Text(text, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
    }
}

/** Translucent frosted-glass hero secondary button. */
@Composable
fun HeroGlassButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    shape: Shape = HeroButtonShape,
) {
    Button(
        onClick = onClick,
        enabled = enabled,
        shape = shape,
        colors = ButtonDefaults.buttonColors(
            containerColor = Color.White.copy(alpha = 0.16f),
            contentColor = Color.White,
            disabledContainerColor = Color.White.copy(alpha = 0.08f),
            disabledContentColor = Color.White.copy(alpha = 0.45f),
        ),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
        modifier = Modifier.defaultMinSize(minHeight = 44.dp).then(modifier),
    ) {
        if (icon != null) {
            Icon(icon, null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
        }
        Text(text, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
    }
}

/** The main action is the light button (design/unified-library.md). */
@Composable
fun PrimaryLightButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    enabled: Boolean = true,
) {
    Button(
        onClick = onClick,
        enabled = enabled,
        shape = ControlShape,
        colors = ButtonDefaults.buttonColors(
            containerColor = Pearl,
            contentColor = PearlInk,
            disabledContainerColor = CardElevated,
            disabledContentColor = Dim,
        ),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
        modifier = Modifier.defaultMinSize(minHeight = 44.dp).then(modifier),
    ) {
        if (icon != null) {
            Icon(icon, null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
        }
        Text(text, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun QuietActionButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    active: Boolean = false,
    enabled: Boolean = true,
    containerColor: Color = CardElevated,
) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        shape = ControlShape,
        border = if (active) BorderStroke(1.dp, Brand.copy(alpha = 0.55f)) else null,
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = if (active) Brand.copy(alpha = 0.16f) else containerColor,
            contentColor = Ink,
            disabledContainerColor = CardBg,
            disabledContentColor = Dim,
        ),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
        modifier = Modifier.defaultMinSize(minHeight = 44.dp).then(modifier),
    ) {
        if (icon != null) {
            Icon(
                icon,
                null,
                tint = if (!enabled) Dim else if (active) Brand else Ink,
                modifier = Modifier.size(18.dp),
            )
            Spacer(Modifier.width(6.dp))
        }
        Text(text, fontWeight = FontWeight.Medium, fontSize = 14.sp, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun SectionHeader(
    title: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    trailing: (@Composable RowScope.() -> Unit)? = null,
    horizontalPadding: Dp = 20.dp,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier.fillMaxWidth().padding(horizontal = horizontalPadding, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = title,
            color = Ink,
            fontSize = 18.sp,
            fontWeight = FontWeight.SemiBold,
            letterSpacing = (-0.2).sp,
            modifier = Modifier.weight(1f),
        )
        if (trailing != null) {
            trailing()
        } else if (actionLabel != null && onAction != null) {
            TextButton(onClick = onAction, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp)) {
                Text(actionLabel, color = Dim, fontSize = 13.sp, fontWeight = FontWeight.Medium)
            }
        }
    }
}

/** Shared key-value metadata row used by detail, track-info, and provenance sheets. */
@Composable
internal fun DetailInfoRow(
    label: String,
    value: String,
    valueColor: Color = Ink,
    fontSize: TextUnit = 13.sp,
    maxLines: Int = 2,
    tabularNums: Boolean = false,
    onClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text = label, color = Dim, fontSize = fontSize, fontWeight = FontWeight.Medium)
        Spacer(Modifier.width(12.dp))
        Text(
            text = value,
            color = valueColor,
            style = if (tabularNums) {
                TextStyle(fontSize = fontSize, fontWeight = FontWeight.SemiBold, fontFeatureSettings = "tnum")
            } else {
                TextStyle(fontSize = fontSize, fontWeight = FontWeight.SemiBold)
            },
            textAlign = TextAlign.End,
            maxLines = maxLines,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
    }
}

/** Shared selectable filter/facet pill chip with borderless resting surface. */
@Composable
internal fun FilterPillChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    selectedBg: Color = CardBg,
    unselectedBg: Color = CardElevated,
    selectedTextColor: Color = Ink,
    selectedBorderColor: Color? = null,
    selectedBorderWidth: Dp = 0.75.dp,
    fontSize: TextUnit = 12.sp,
    horizontalPadding: Dp = 12.dp,
    verticalPadding: Dp = 7.dp,
    minHeight: Dp? = null,
    fixedHeight: Dp? = null,
) {
    Box(
        modifier = modifier
            .then(if (fixedHeight != null) Modifier.height(fixedHeight) else if (minHeight != null) Modifier.heightIn(min = minHeight) else Modifier)
            .clip(PillShape)
            .background(if (selected) selectedBg else unselectedBg)
            .then(if (selected && selectedBorderColor != null) Modifier.border(selectedBorderWidth, selectedBorderColor, PillShape) else Modifier)
            .clickable(onClick = onClick)
            .padding(horizontal = horizontalPadding, vertical = verticalPadding),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (selected) selectedTextColor else Dim,
            fontSize = fontSize,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
