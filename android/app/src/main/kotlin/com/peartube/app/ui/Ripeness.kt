package com.peartube.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.Entry

/**
 * How ripe a title is: how many whole copies the swarm has to play from (design B · Ripeness).
 * Every state comes from fields the engine reports today; nothing here guesses a count.
 */
sealed interface Ripeness {
    /** The word shown next to the pear. */
    val word: String

    /** What TalkBack reads for the pear and its word. */
    val spoken: String

    /** The swarm has not settled and this phone has no whole copy. A Rust engine always lands here. */
    data object Checking : Ripeness {
        override val word = "Checking"
        override val spoken = "Still checking who has a copy."
    }

    /** This phone holds a whole copy; the swarm has not settled yet. */
    data object HereChecking : Ripeness {
        override val word = "Here · checking"
        override val spoken = "On this phone. Still checking who else has a copy."
    }

    /** The swarm settled and the copy on this phone is the only one seen. */
    data object LastPear : Ripeness {
        override val word = "Last pear"
        override val spoken = "Last pear. Only copy, on this phone."
    }

    /** The swarm settled with [copies] whole copies to play from, this phone's included. */
    data class Ripe(val copies: Int) : Ripeness {
        override val word = if (copies == 1) "Ripe · 1 copy" else "Ripe · $copies copies"
        override val spoken = if (copies == 1) "Ripe. 1 copy to play from." else "Ripe. $copies copies to play from."
    }

    /** The swarm settled and nobody, this phone included, has a whole copy. */
    data object NoneSeen : Ripeness {
        override val word = "None seen"
        override val spoken = "No copies seen right now."
    }
}

/** A whole copy is on this phone: stored, or fully cached (the engine's fullCache rule). */
private fun isHere(entry: Entry): Boolean =
    entry.local || (entry.size > 0L && entry.cachedBytes >= entry.size)

/** The ripeness of one title from its swarm fields. */
fun ripenessOf(entry: Entry): Ripeness {
    val here = isHere(entry)
    if (!entry.swarmState.equals("settled", ignoreCase = true)) {
        return if (here) Ripeness.HereChecking else Ripeness.Checking
    }
    val peers = entry.seeders.coerceAtLeast(0)
    return when {
        here && peers == 0 -> Ripeness.LastPear
        peers + (if (here) 1 else 0) > 0 -> Ripeness.Ripe(peers + if (here) 1 else 0)
        else -> Ripeness.NoneSeen
    }
}

/**
 * The ripeness of an album: as ripe as its least shared song, so the word never promises more
 * than every song has. Null for an album with no songs.
 */
fun ripenessOf(entries: List<Entry>): Ripeness? {
    if (entries.isEmpty()) return null
    val each = entries.map(::ripenessOf)
    if (each.any { it == Ripeness.Checking || it == Ripeness.HereChecking }) {
        return if (entries.all(::isHere)) Ripeness.HereChecking else Ripeness.Checking
    }
    return when {
        Ripeness.NoneSeen in each -> Ripeness.NoneSeen
        Ripeness.LastPear in each -> Ripeness.LastPear
        else -> Ripeness.Ripe(each.minOf { (it as Ripeness.Ripe).copies })
    }
}

// Lazy: a graphics Path needs the Android runtime, and the pure ripeness rules above must load without it.
private val pearBody by lazy {
    PathParser().parsePathString(
        "M12 6.2c-1.8 0-2.9 1.4-2.9 3.1 0 1.2-.6 2-1.6 3.1C6.4 13.5 6 14.7 6 16c0 3 2.7 5 6 5s6-2 6-5c0-1.3-.4-2.5-1.5-3.6-1-1.1-1.6-1.9-1.6-3.1 0-1.7-1.1-3.1-2.9-3.1z",
    ).toPath()
}
private val pearLeaf by lazy { PathParser().parsePathString("M12.2 4.6c.9-1.3 2.4-1.7 3.6-1.2-.5 1.3-1.9 1.9-3.6 1.2z").toPath() }
private val pearSpark by lazy { PathParser().parsePathString("M19.5 3.5v3M18 5h3").toPath() }

private fun pearColor(ripeness: Ripeness): Color = when (ripeness) {
    is Ripeness.Ripe -> Warn
    Ripeness.LastPear -> BrandHover
    Ripeness.NoneSeen -> Dim
    Ripeness.Checking, Ripeness.HereChecking -> Ink
}

/** The pear alone: filled when copies are seen, dashed while the swarm is still checking. */
@Composable
fun PearGlyph(ripeness: Ripeness, size: Dp = 14.dp, modifier: Modifier = Modifier) {
    val color = pearColor(ripeness)
    val filled = ripeness is Ripeness.Ripe || ripeness == Ripeness.LastPear
    val checking = ripeness == Ripeness.Checking || ripeness == Ripeness.HereChecking
    Canvas(modifier.size(size)) {
        val unit = this.size.minDimension / 24f
        scale(unit, unit, pivot = Offset.Zero) {
            if (filled) clipPath(pearBody) { drawRect(color) }
            val stroke = Stroke(
                width = 1.6f,
                cap = StrokeCap.Round,
                pathEffect = if (checking) PathEffect.dashPathEffect(floatArrayOf(2.2f, 2f)) else null,
            )
            drawPath(pearBody, color, style = stroke)
            drawLine(color, Offset(12f, 6.2f), Offset(12f, 3.6f), strokeWidth = 1.6f, cap = StrokeCap.Round)
            drawPath(pearLeaf, color)
            if (ripeness == Ripeness.LastPear) drawPath(pearSpark, color, style = Stroke(width = 1.6f, cap = StrokeCap.Round))
        }
    }
}

/** Pear plus word, read by TalkBack as one sentence. */
@Composable
fun RipenessLabel(
    ripeness: Ripeness,
    modifier: Modifier = Modifier,
    color: Color = Dim,
    fontSize: TextUnit = 12.sp,
) {
    Row(
        modifier = modifier.clearAndSetSemantics { contentDescription = ripeness.spoken },
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PearGlyph(ripeness, size = (fontSize.value + 2f).dp)
        Text(ripeness.word, color = color, fontSize = fontSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}
