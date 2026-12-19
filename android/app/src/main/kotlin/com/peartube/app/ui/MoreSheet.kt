package com.peartube.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AcquireJob
import com.peartube.app.DownloadProgress
import com.peartube.app.PinnedItem
import com.peartube.app.downloadingPins
import com.peartube.app.monogram

/**
 * One row of the More sheet's DOWNLOADS list: [fraction] while it downloads, otherwise a [detail] line.
 * [entryKey] names the library entry behind a finished kept copy, so the row can show its ripeness.
 */
internal data class MoreDownloadRow(
    val key: String,
    val title: String,
    val fraction: Float?,
    val detail: String?,
    val entryKey: String? = null,
)

/** Under the DOWNLOADS header: the list holds this phone's downloads only. */
internal const val MORE_DOWNLOADS_CAPTION = "This phone's downloads. Other devices keep their own."

/** How many download rows the closed list shows; a "N more" row opens the rest in place. */
internal const val MORE_SHEET_ROWS = 4

/**
 * The More sheet's downloads, from data the app already holds. Active ones come first: relay downloads
 * ([jobs]), files saving to the phone's Downloads folder ([exports], titled by [titleOf]) and copies being
 * kept on this phone ([pins]). Finished ones follow, newest first: kept copies, which are on this phone,
 * then relay downloads with their status ("Added", "Failed…").
 */
internal fun moreDownloadRows(
    jobs: List<AcquireJob>,
    exports: Map<String, DownloadProgress>,
    pins: List<PinnedItem>,
    titleOf: (String) -> String?,
    limit: Int = 4,
): List<MoreDownloadRow> {
    fun fractionOf(done: Long, total: Long): Float? =
        if (total > 0L) (done.toFloat() / total.toFloat()).coerceIn(0f, 1f) else null
    val pinsNewest = pins.sortedByDescending { it.at }
    val active = jobs.filter { it.isActive }.map { job ->
        val fraction = job.progressFraction
        MoreDownloadRow(
            key = "job:${job.jobId}",
            title = job.title.ifBlank { job.id },
            fraction = fraction,
            // A BitTorrent save says how long it has waited for peers, or how fast they send, under its bar.
            detail = when {
                job.isFindingPeers -> job.note ?: job.statusLabel()
                fraction == null -> job.statusLabel()
                else -> job.note
            },
        )
    } + exports.map { (key, progress) ->
        val fraction = fractionOf(progress.bytes, progress.total)
        MoreDownloadRow(
            key = "export:$key",
            title = titleOf(key) ?: key,
            fraction = fraction,
            detail = if (fraction == null) "Saving to Downloads" else null,
        )
    } + downloadingPins(pinsNewest).map { pin ->
        MoreDownloadRow(
            key = "pin:${pin.key}",
            title = pin.title.ifBlank { pin.id.ifBlank { pin.key } },
            fraction = fractionOf(pin.localBytes, pin.size),
            detail = null,
        )
    }
    val finished = pinsNewest.filter { it.size > 0L && it.localBytes >= it.size }.map { pin ->
        MoreDownloadRow(
            key = "pin:${pin.key}",
            title = pin.title.ifBlank { pin.id.ifBlank { pin.key } },
            fraction = null,
            detail = "On this phone",
            entryKey = pin.key,
        )
    } + jobs.filterNot { it.isActive }.asReversed().map { job ->
        MoreDownloadRow(
            key = "job:${job.jobId}",
            title = job.title.ifBlank { job.id },
            fraction = null,
            detail = job.statusLabel(),
        )
    }
    return (active + finished).take(limit)
}

/**
 * The ⋮ More sheet: DOWNLOADS (active and finished) and ALSO HERE (TVs, Add a link, Settings, Sharing).
 * [rows] holds every download; the sheet shows the first [MORE_SHEET_ROWS] and a "N more" row that shows
 * the rest in place. A finished row shows the ripeness of its entry ([ripenessOf]) instead of its detail.
 * Each action closes the sheet first; Back and a tap outside close it too.
 */
@Composable
internal fun MoreSheet(
    rows: List<MoreDownloadRow>,
    ripenessOf: (String) -> Ripeness?,
    onOpenCast: () -> Unit,
    onOpenAdd: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenSharing: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(28.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .shadow(24.dp, shape)
            .clip(shape)
            .background(CardBg)
            // A short window (a phone on its side) cannot fit four downloads and the four places, so the sheet scrolls.
            .verticalScroll(rememberScrollState())
            .padding(start = 18.dp, end = 18.dp, top = 8.dp, bottom = 18.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .align(Alignment.CenterHorizontally)
                .clickable(role = Role.Button, onClick = onClose)
                .semantics { contentDescription = "Close more" }
                .padding(horizontal = 24.dp, vertical = 6.dp),
        ) {
            Box(Modifier.width(36.dp).height(4.dp).clip(PillShape).background(Line))
        }
        MoreSectionLabel("Downloads")
        Text(MORE_DOWNLOADS_CAPTION, color = Dim, fontSize = 13.sp)
        if (rows.isEmpty()) {
            Text("Nothing downloading", color = Dim, fontSize = 14.sp)
        }
        var showAll by rememberSaveable { mutableStateOf(false) }
        val shown = if (showAll) rows else rows.take(MORE_SHEET_ROWS)
        shown.forEach { row -> MoreDownloadRowView(row, row.entryKey?.let(ripenessOf)) }
        val hidden = rows.size - shown.size
        if (hidden > 0) {
            Text(
                text = "$hidden more",
                color = Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(role = Role.Button) { showAll = true }
                    .padding(vertical = 10.dp),
            )
        }
        Spacer(Modifier.height(2.dp))
        MoreSectionLabel("Also here")
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            MoreAction(CastIcon, "TVs", onOpenCast)
            MoreAction(AddIcon, "Add a link", onOpenAdd)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            MoreAction(SettingsIcon, "Settings", onOpenSettings)
            MoreAction(DevicesIcon, "Sharing", onOpenSharing)
        }
    }
}

@Composable
private fun MoreSectionLabel(text: String) {
    Text(
        text = text.uppercase(),
        color = Dim,
        fontSize = 12.sp,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = 1.4.sp,
    )
}

@Composable
private fun MoreDownloadRowView(row: MoreDownloadRow, ripeness: Ripeness?) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(
            modifier = Modifier.size(40.dp).clip(RoundedCornerShape(10.dp)).background(CardElevated),
            contentAlignment = Alignment.Center,
        ) {
            Text(monogram(row.title), color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Bold)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = row.title,
                color = Ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val fraction = row.fraction
            if (fraction != null) {
                Box(Modifier.fillMaxWidth().height(3.dp).clip(PillShape).background(Line)) {
                    Box(Modifier.fillMaxWidth(fraction).height(3.dp).background(Pearl))
                }
            }
            if (ripeness != null) {
                RipenessLabel(ripeness, fontSize = 13.sp)
            } else if (row.detail != null) {
                Text(row.detail, color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        row.fraction?.let { Text("${(it * 100f).toInt()}%", color = Dim, fontSize = 13.sp) }
    }
}

@Composable
private fun RowScope.MoreAction(icon: ImageVector, label: String, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .weight(1f)
            .height(48.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(CardElevated)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(icon, contentDescription = null, tint = Ink, modifier = Modifier.size(20.dp))
        Text(label, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}
