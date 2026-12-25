package com.peartube.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.Entry
import com.peartube.app.EntryMediaInfo
import com.peartube.app.LibraryTile
import com.peartube.app.LoopbackApi
import com.peartube.app.Status
import com.peartube.app.downloadingLabel
import com.peartube.app.isDownloading
import com.peartube.app.isPlayableMusicEntry
import com.peartube.app.isSaved
import com.peartube.app.isSc
import com.peartube.app.isYt
import com.peartube.app.plural
import com.peartube.shared.formatBytes
import java.util.Locale
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

internal data class ProvenanceSummary(
    val truthLine: String,
    val originValue: String,
    val storageValue: String,
    val fitValue: String,
    val mediaDeferred: Boolean = false,
    val onDeviceDot: Boolean = false,
    val isLosslessOrHiRes: Boolean = false,
    val isYoutubeMuted: Boolean = false,
)

/** What the sheet knows about [LibraryTile]'s first file; shared by the album and the title screen. */
@Stable
internal class ProvenanceProbe(private val api: LoopbackApi, private val scope: CoroutineScope, saved: Boolean) {
    var media by mutableStateOf<EntryMediaInfo?>(null)
        private set
    var deferred by mutableStateOf(!saved)
        private set
    var checking by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set

    /** Law 5: only a file saved on this phone is read without a tap; other files wait for [check]. */
    suspend fun readSaved(entry: Entry) {
        val saved = isSaved(entry)
        deferred = !saved
        error = null
        if (!saved || media != null) return
        api.entryInfo(entry.key, read = false).onSuccess { res ->
            if (res.media != null) media = res.media
            deferred = res.mediaDeferred && res.media == null
        }.onFailure {
            // Deferred keeps Check sources in the sheet, as the retry.
            deferred = true
            error = "Couldn't read this file's details."
        }
    }

    fun check(entry: Entry) {
        if (checking) return
        checking = true
        error = null
        scope.launch {
            val res = api.entryInfo(entry.key, read = true)
            checking = false
            res.onSuccess { info ->
                if (info.media != null) {
                    media = info.media
                    deferred = false
                } else {
                    // The reply to an explicit read is never deferred; stay deferred so the user can try again.
                    error = "Peers did not return file header yet. Try again shortly."
                }
            }.onFailure { err ->
                error = err.message ?: "Could not check file sources right now."
            }
        }
    }
}

@Composable
internal fun rememberProvenanceProbe(api: LoopbackApi, tileKey: String, entry: Entry?): ProvenanceProbe {
    val scope = rememberCoroutineScope()
    val saved = entry != null && isSaved(entry)
    val probe = remember(tileKey) { ProvenanceProbe(api, scope, saved) }
    LaunchedEffect(probe, entry?.key, saved) {
        if (entry != null) probe.readSaved(entry)
    }
    return probe
}

/** The library that lists the user's own files. It says nothing about which device holds a copy. */
private const val OWN_LIBRARY = "Your library"

private fun isLibraryOrigin(origin: String) = origin == OWN_LIBRARY || origin.endsWith("'s library")

private fun uncheckedFit(anySaved: Boolean) =
    if (anySaved) "Not checked yet" else "Not checked yet · Not saved on this phone"

internal fun resolveEntryOriginLabel(entry: Entry?, status: Status?): String {
    if (entry == null) return "PearTube swarm"
    if (isSaved(entry)) return "On device"
    val srcKey = entry.source.trim()
    if (srcKey.isNotEmpty() && status != null) {
        val matched = status.sources.firstOrNull { it.key.equals(srcKey, ignoreCase = true) }
        val main = matched?.primary == true ||
            srcKey.equals(status.channel, ignoreCase = true) || srcKey.equals(status.tracker, ignoreCase = true)
        if (main && (status.writable || matched?.writable == true)) return OWN_LIBRARY
        val alias = matched?.alias?.trim().orEmpty()
        if (alias.isNotEmpty()) return "$alias's library"
        // Not writable: another person's channel saved as the tracker, or the user's own while the vault is locked.
        if (main) return "Main channel"
    }
    if (isYt(entry)) return "YouTube"
    if (isSc(entry)) return "SoundCloud"
    if (srcKey.isNotEmpty()) return "Followed channel"
    return "PearTube swarm"
}

private fun hasVerifiedLosslessUrl(entry: Entry?): Boolean {
    if (entry == null || !isSaved(entry)) return false
    val clean = entry.streamUrl.substringBefore('?').lowercase(Locale.ROOT)
    return clean.endsWith(".flac") || clean.endsWith(".alac") || clean.endsWith(".wav") || clean.endsWith(".aiff")
}

internal fun buildAlbumProvenance(
    album: LibraryTile,
    status: Status?,
    mediaInfo: EntryMediaInfo?,
    mediaDeferred: Boolean,
): ProvenanceSummary {
    val entries = album.items.map { it.entry }
    val primary = entries.firstOrNull()
    val totalCount = entries.size
    val allLocked = totalCount > 0 && entries.all { it.locked }
    val playableCount = entries.count { isPlayableMusicEntry(it) }
    val unplayable = totalCount == 0 || playableCount == 0
    val savedCount = entries.count { isSaved(it) && isPlayableMusicEntry(it) }
    val ytCount = entries.count { isYt(it) }
    val nonYtSaved = entries.count { isSaved(it) && !isYt(it) && isPlayableMusicEntry(it) }
    val allSaved = totalCount > 0 && savedCount == totalCount
    val cachedTotal = entries.sumOf { it.cachedBytes }
    val downloading = entries.filter { isDownloading(it) && isPlayableMusicEntry(it) }
    val totalSize = album.totalSize
    val sizeText = totalSize.takeIf { it > 0L }?.let { formatBytes(it) }
    val origin = resolveEntryOriginLabel(primary, status)
    val verifiedLossless = mediaInfo?.isLosslessAudio == true || hasVerifiedLosslessUrl(primary)

    val truthLine = when {
        allLocked -> "Subscriber pass needed ▾"
        unplayable -> "Unavailable ▾"
        nonYtSaved > 0 && ytCount > 0 -> "$nonYtSaved saved · $ytCount YouTube ▾"
        album.isYoutubeOnly && allSaved -> listOfNotNull("AAC 128 kbps", "On device", sizeText).joinToString(" · ") + " ▾"
        album.isYoutubeOnly -> "Stream · YouTube ▾"
        allSaved && verifiedLossless -> listOfNotNull("Lossless", "On device", sizeText).joinToString(" · ") + " ▾"
        allSaved -> listOfNotNull("On device", sizeText).joinToString(" · ") + " ▾"
        downloading.isNotEmpty() -> downloadingLabel(downloading) + " ▾"
        savedCount > 0 -> "$savedCount of $totalCount on device ▾"
        isLibraryOrigin(origin) -> listOfNotNull(origin, sizeText).joinToString(" · ") + " ▾"
        else -> listOfNotNull("Stream · $origin", sizeText).joinToString(" · ") + " ▾"
    }

    val originRow = when {
        allLocked -> "$origin (Encrypted pass required)"
        unplayable -> "Unavailable"
        nonYtSaved > 0 && ytCount > 0 -> "$nonYtSaved on device · $ytCount YouTube"
        album.isYoutubeOnly && allSaved -> "On device (YouTube copy)"
        album.isYoutubeOnly -> "YouTube"
        allSaved -> "On device"
        savedCount > 0 -> "$origin ($savedCount of $totalCount saved)"
        else -> origin
    }

    val storageRow = when {
        allLocked -> "Pass required to play"
        unplayable -> "No playable stream"
        allSaved && sizeText != null -> "$sizeText · Saved on device"
        allSaved -> "Saved on device (${plural(totalCount, "track", "tracks")})"
        downloading.isNotEmpty() -> downloadingLabel(downloading)
        cachedTotal > 0L && sizeText != null -> "${formatBytes(cachedTotal)} of $sizeText cached"
        sizeText != null -> "$sizeText · Streams on demand"
        else -> "${plural(totalCount, "track", "tracks")} · Streams on demand"
    }

    val fitRow = when {
        allLocked -> "Encrypted · Pass required"
        unplayable -> "Unavailable"
        mediaInfo != null -> mediaInfo.audioFitSummary().ifBlank {
            if (verifiedLossless) "Lossless audio" else "Verified audio"
        }
        album.isYoutubeOnly -> "AAC ~128 kbps · YouTube copy"
        verifiedLossless -> "Lossless · Local file"
        mediaDeferred -> uncheckedFit(entries.any { isSaved(it) })
        else -> "Standard audio · ${plural(totalCount, "track", "tracks")}"
    }

    return ProvenanceSummary(
        truthLine = truthLine,
        originValue = originRow,
        storageValue = storageRow,
        fitValue = fitRow,
        mediaDeferred = mediaDeferred && mediaInfo == null && !allLocked && !unplayable,
        onDeviceDot = allSaved && !album.isYoutubeOnly && !unplayable,
        isLosslessOrHiRes = verifiedLossless && !unplayable,
        isYoutubeMuted = album.isYoutubeOnly,
    )
}

internal fun buildVideoProvenance(
    tile: LibraryTile,
    primaryEntry: Entry?,
    status: Status?,
    mediaInfo: EntryMediaInfo?,
    mediaDeferred: Boolean,
): ProvenanceSummary {
    val savedHere = primaryEntry?.let { isSaved(it) } == true || tile.allSaved
    val origin = resolveEntryOriginLabel(primaryEntry, status)
    val bytes = primaryEntry?.size?.takeIf { it > 0L } ?: tile.totalSize
    val sizeText = bytes.takeIf { it > 0L }?.let { formatBytes(it) }
    val cachedBytes = primaryEntry?.cachedBytes ?: 0L
    val downloading = primaryEntry != null && !savedHere && isDownloading(primaryEntry)
    val tier = mediaInfo?.primaryVideo?.resolutionTier
    val hdr = mediaInfo?.primaryVideo?.hdr?.takeIf { it.isNotBlank() }
    val tierLabel = listOfNotNull(tier, hdr).joinToString(" ").takeIf { it.isNotBlank() }

    val truthLine = when {
        primaryEntry?.locked == true -> "Subscriber pass needed ▾"
        savedHere -> listOfNotNull(tierLabel, "On device", sizeText).joinToString(" · ") + " ▾"
        downloading && primaryEntry != null -> downloadingLabel(listOf(primaryEntry)) + " ▾"
        isLibraryOrigin(origin) -> listOfNotNull(tierLabel, origin, sizeText).joinToString(" · ") + " ▾"
        else -> listOfNotNull(tierLabel, "Stream · $origin", sizeText).joinToString(" · ") + " ▾"
    }

    val originRow = when {
        primaryEntry?.locked == true -> "$origin (Encrypted pass required)"
        savedHere -> "On device"
        else -> origin
    }

    val storageRow = when {
        savedHere && sizeText != null -> "$sizeText · Saved on device"
        savedHere -> "Saved on device"
        downloading && primaryEntry != null -> downloadingLabel(listOf(primaryEntry))
        cachedBytes > 0L && sizeText != null -> "${formatBytes(cachedBytes)} of $sizeText cached"
        sizeText != null -> "$sizeText · Streams on demand"
        else -> "Streams on demand"
    }

    val fitRow = when {
        mediaInfo != null -> mediaInfo.videoFitSummary().ifBlank { "Verified video container" }
        mediaDeferred -> uncheckedFit(savedHere || tile.items.any { isSaved(it.entry) })
        else -> if (tile.items.size > 1) "${tile.items.size} copies in library" else "Library copy"
    }

    return ProvenanceSummary(
        truthLine = truthLine,
        originValue = originRow,
        storageValue = storageRow,
        fitValue = fitRow,
        mediaDeferred = mediaDeferred && mediaInfo == null && primaryEntry?.locked != true,
        onDeviceDot = savedHere && primaryEntry?.locked != true,
        isLosslessOrHiRes = tier == "4K" || hdr != null,
        isYoutubeMuted = false,
    )
}

internal fun buildExternalAlbumProvenance(
    sourceLabel: String,
    totalTracks: Int,
    ownedCount: Int,
): ProvenanceSummary {
    val cleanSource = sourceLabel.ifBlank { "YouTube Music" }
    val remoteOnly = (totalTracks - ownedCount).coerceAtLeast(0)
    val truthLine = when {
        ownedCount > 0 && remoteOnly > 0 -> "$ownedCount saved · $remoteOnly YouTube ▾"
        totalTracks > 0 && ownedCount >= totalTracks -> "On device · ${plural(ownedCount, "track", "tracks")} ▾"
        else -> "Stream · $cleanSource ▾"
    }
    val originRow = when {
        ownedCount > 0 && remoteOnly > 0 -> "$ownedCount in your library · $remoteOnly $cleanSource"
        totalTracks > 0 && ownedCount >= totalTracks -> "In your library"
        else -> cleanSource
    }
    val storageRow = when {
        totalTracks > 0 && ownedCount >= totalTracks -> "Saved in your library"
        ownedCount > 0 -> "$ownedCount of $totalTracks tracks in library"
        else -> "Streaming · Not saved on device"
    }
    val fitRow = when {
        totalTracks > 0 && ownedCount >= totalTracks -> "Library copy"
        else -> "AAC ~128 kbps · External stream"
    }
    return ProvenanceSummary(
        truthLine = truthLine,
        originValue = originRow,
        storageValue = storageRow,
        fitValue = fitRow,
        mediaDeferred = false,
        onDeviceDot = totalTracks > 0 && ownedCount >= totalTracks,
        isLosslessOrHiRes = false,
        isYoutubeMuted = false,
    )
}

/**
 * Wave 1 #1 & Law 6 — One calm 12sp tabular Truth Line directly under the primary warm Pearl CTA,
 * wrapped in an accessible 44dp touch target that opens the 3-row Provenance Bottom Sheet.
 */
@Composable
internal fun CalmProvenanceTruthLine(
    summary: ProvenanceSummary,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    centered: Boolean = true,
) {
    Row(
        modifier = modifier
            .heightIn(min = 44.dp)
            .clip(PillShape)
            .semantics { contentDescription = "Provenance details" }
            .testTag("provenance.truth_line")
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp, if (centered) Alignment.CenterHorizontally else Alignment.Start),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (summary.onDeviceDot) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(Accent),
            )
        }
        Text(
            text = summary.truthLine,
            color = when {
                summary.isYoutubeMuted -> Warn
                summary.onDeviceDot -> Ink.copy(alpha = 0.86f)
                else -> Dim
            },
            style = TextStyle(
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                fontFeatureSettings = "tnum",
                letterSpacing = 0.1.sp,
            ),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Clean 3-row Provenance Bottom Sheet (1. Origin, 2. Size / Storage, 3. Fit / Source)
 * with explicit `Check sources` action when `mediaDeferred` (Law 5: zero background probes).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ProvenanceBottomSheet(
    title: String,
    summary: ProvenanceSummary,
    checking: Boolean = false,
    checkError: String? = null,
    onCheckSources: (() -> Unit)? = null,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = CardBg,
        contentColor = Ink,
        dragHandle = {
            Box(
                modifier = Modifier
                    .padding(top = 12.dp, bottom = 8.dp)
                    .size(width = 36.dp, height = 4.dp)
                    .clip(PillShape)
                    .background(GlassBorder),
            )
        },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .testTag("provenance.sheet")
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = "PROVENANCE",
                    color = Dim,
                    fontSize = 10.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    letterSpacing = 1.2.sp,
                )
                Text(
                    text = title,
                    color = Ink,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            val cardShape = RoundedCornerShape(14.dp)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .cardSurface(cardShape)
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(11.dp),
            ) {
                ProvenanceSheetRow(
                    label = "Origin",
                    value = summary.originValue,
                    valueColor = if (summary.onDeviceDot) Accent else Ink,
                )
                HorizontalDivider(color = ListDivider, thickness = 0.5.dp)
                ProvenanceSheetRow(
                    label = "Storage",
                    value = summary.storageValue,
                )
                HorizontalDivider(color = ListDivider, thickness = 0.5.dp)
                ProvenanceSheetRow(
                    label = "Fit & Source",
                    value = summary.fitValue,
                    valueColor = if (summary.isLosslessOrHiRes) Accent else if (summary.mediaDeferred) Dim else Ink,
                )
            }

            if (checkError != null) {
                Text(
                    text = checkError,
                    color = Warn,
                    fontSize = 12.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (summary.mediaDeferred && onCheckSources != null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(PillShape)
                        .background(Pearl)
                        .clickable(enabled = !checking, onClick = onCheckSources)
                        .padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (checking) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            color = PearlInk,
                            strokeWidth = 2.dp,
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = "Checking sources…",
                            color = PearlInk,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    } else {
                        Icon(
                            imageVector = GlobeIcon,
                            contentDescription = null,
                            tint = PearlInk,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = "Check sources",
                            color = PearlInk,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ProvenanceSheetRow(
    label: String,
    value: String,
    valueColor: Color = Ink,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            color = Dim,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = value,
            color = valueColor,
            style = TextStyle(
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                fontFeatureSettings = "tnum",
            ),
            textAlign = TextAlign.End,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
    }
}
