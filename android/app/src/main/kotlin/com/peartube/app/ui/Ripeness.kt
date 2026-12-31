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
import com.peartube.app.isListedSong
import com.peartube.app.isSaved
import com.peartube.app.lookupRuns
import com.peartube.app.noDeviceHasIt

/**
 * How ripe a title is: how many whole copies the swarm has to play from (design B · Ripeness).
 * Every state comes from fields the engine reports today; nothing here guesses a count.
 */
sealed interface Ripeness {
    /** The word shown next to the pear. */
    val word: String

    /** What TalkBack reads for the pear and its word. */
    val spoken: String

    /** A lookup runs now and this phone has no whole copy. */
    data object Checking : Ripeness {
        override val word = "Checking"
        override val spoken = "Still checking who has a copy."
    }

    /** This phone holds a whole copy; what the swarm holds is not known. */
    data object Here : Ripeness {
        override val word = "Here"
        override val spoken = "On this phone."
    }

    /** This phone holds a whole copy; the swarm settled and no other whole copy is connected now. */
    data object HereNoneSeen : Ripeness {
        override val word = "Here · none seen"
        override val spoken = "On this phone. No other copies seen right now."
    }

    /** This phone holds a whole copy; the swarm settled with [others] other whole copies connected. */
    data class HereRipe(val others: Int) : Ripeness {
        override val word = "Here · ripe"
        override val spoken = if (others == 1) "On this phone. 1 other copy seen." else "On this phone. $others other copies seen."
    }

    /** The swarm settled with [copies] whole copies to play from, this phone's included. */
    data class Ripe(val copies: Int) : Ripeness {
        override val word = if (copies == 1) "Ripe · 1 copy" else "Ripe · $copies copies"
        override val spoken = if (copies == 1) "Ripe. 1 copy to play from." else "Ripe. $copies copies to play from."
    }

    /** No whole copy was observed at settlement. */
    data object NoneSeen : Ripeness {
        override val word = "None seen"
        override val spoken = "No copies seen right now."
    }

    /** The swarm settled, nobody has the song, and this phone has no whole copy: it cannot play now. */
    data object NoDevice : Ripeness {
        override val word = "No device right now"
        override val spoken = "No device has it right now."
    }
}

private fun Entry.settled() = swarmState.equals("settled", ignoreCase = true)
private fun Entry.peers() = seeders.coerceAtLeast(0)
private fun Entry.copiesSeen() = peers() + if (isSaved(this)) 1 else 0
private fun settledRipeness(copies: Int) = if (copies == 0) Ripeness.NoneSeen else Ripeness.Ripe(copies)
private fun hereRipeness(others: Int) = if (others == 0) Ripeness.HereNoneSeen else Ripeness.HereRipe(others)

/**
 * A saved title always reads in the Here family; Ripe and None seen are only for titles not on this phone.
 * Null when nothing is known: the title is not here, its swarm has not settled and no lookup runs.
 */
fun ripenessOf(entry: Entry): Ripeness? = when {
    isSaved(entry) -> if (entry.settled()) hereRipeness(entry.peers()) else Ripeness.Here
    noDeviceHasIt(entry) -> Ripeness.NoDevice
    entry.settled() -> settledRipeness(entry.peers())
    entry.lookupRuns() -> Ripeness.Checking
    else -> null
}

// A yt: release can be a channel blob. Direct streams are identified by sourceKind, not release id.
internal fun isSwarmSong(entry: Entry): Boolean = isListedSong(entry) &&
    !entry.sourceKind.equals("external", ignoreCase = true) && !entry.sourceKind.equals("discover", ignoreCase = true)

/**
 * An album as ripe as its weakest playable swarm song. A fully saved album takes its weakest Here state; otherwise
 * every song must settle before a count is shown, and it is checking only while a lookup of one of its songs runs.
 * Songs that no device has do not speak for the rest of the album.
 */
fun ripenessOf(entries: List<Entry>): Ripeness? {
    val (none, rest) = entries.filter(::isSwarmSong).partition(::noDeviceHasIt)
    return if (rest.isEmpty() && none.isNotEmpty()) Ripeness.NoDevice else weakestRipeness(rest)
}

/** One required file per song or episode. Alternate versions are not additional copies. */
internal fun weakestRipeness(files: List<Entry>): Ripeness? {
    if (files.isEmpty()) return null
    val settled = files.all { it.settled() }
    return when {
        files.all(::isSaved) -> if (settled) hereRipeness(files.minOf { it.peers() }) else Ripeness.Here
        settled -> settledRipeness(files.minOf { it.copiesSeen() })
        files.any { it.lookupRuns() } -> Ripeness.Checking
        else -> null
    }
}

// Lazy: a graphics Path needs the Android runtime, and the pure ripeness rules above must load without it.
private val pearBody by lazy {
    PathParser().parsePathString(
        "M12 6.2c-1.8 0-2.9 1.4-2.9 3.1 0 1.2-.6 2-1.6 3.1C6.4 13.5 6 14.7 6 16c0 3 2.7 5 6 5s6-2 6-5c0-1.3-.4-2.5-1.5-3.6-1-1.1-1.6-1.9-1.6-3.1 0-1.7-1.1-3.1-2.9-3.1z",
    ).toPath()
}
private val pearLeaf by lazy { PathParser().parsePathString("M12.2 4.6c.9-1.3 2.4-1.7 3.6-1.2-.5 1.3-1.9 1.9-3.6 1.2z").toPath() }

private fun pearColor(ripeness: Ripeness): Color = when (ripeness) {
    is Ripeness.Ripe -> Warn
    Ripeness.Here, Ripeness.HereNoneSeen, is Ripeness.HereRipe -> BrandHover
    Ripeness.NoneSeen, Ripeness.NoDevice -> Dim
    Ripeness.Checking -> Ink
}

/** The pear alone: filled when a copy is here or seen, dashed while a lookup runs. */
@Composable
fun PearGlyph(ripeness: Ripeness, size: Dp = 14.dp, modifier: Modifier = Modifier) {
    val color = pearColor(ripeness)
    val checking = ripeness == Ripeness.Checking
    val filled = !checking && ripeness != Ripeness.NoneSeen && ripeness != Ripeness.NoDevice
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
