package com.peartube.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.peartube.app.AccountCopyState
import com.peartube.app.AppModel
import com.peartube.app.DebridProviderType
import com.peartube.app.EXTERNAL_MAX_RESOLUTIONS
import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalDebridConfig
import com.peartube.app.ExternalGlobalHit
import com.peartube.app.ExternalHomeRelayConfig
import com.peartube.app.ExternalIndexerConfig
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.ExternalTorrentConfig
import com.peartube.app.ExternalUsenetServerConfig
import com.peartube.app.IndexerProviderType
import com.peartube.app.Screen
import com.peartube.shared.formatBytes
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.Locale

private val USENET_BRIDGE_TYPES = listOf("nzbdav", "altmount", "sabnzbd")

private enum class EditionFilter(val label: String) {
    All("All"),
    Instant("Instant"),
    Uhd("4K"),
    Hd("1080p"),
    Hdr("DV / HDR"),
    P2p("P2P"),
}

private fun candidateResolutionShort(c: ExternalCandidate): String {
    val raw = c.resolution.ifBlank { c.quality }.uppercase(Locale.ROOT)
    return when {
        "2160" in raw || "4K" in raw || "UHD" in raw -> "4K"
        "1080" in raw -> "1080p"
        "720" in raw -> "720p"
        "480" in raw || "SD" in raw -> "480p"
        else -> raw.take(5).ifBlank { "HD" }
    }
}

private fun candidateDynamicRange(c: ExternalCandidate): String? {
    val hdr = c.hdr.uppercase(Locale.ROOT)
    val badges = c.badges.joinToString(" ").uppercase(Locale.ROOT)
    val combined = "$hdr $badges"
    return when {
        "DV" in combined || "DOLBY VISION" in combined -> "DV"
        "HDR10+" in combined -> "HDR10+"
        "HDR" in combined -> "HDR"
        "HLG" in combined -> "HLG"
        else -> null
    }
}

private fun synthesizeEditionHeadline(c: ExternalCandidate): String {
    val src = c.source.trim().ifBlank {
        when {
            "REMUX" in c.quality.uppercase(Locale.ROOT) -> "Blu-ray Remux"
            "BLURAY" in c.quality.uppercase(Locale.ROOT) || "BLU-RAY" in c.quality.uppercase(Locale.ROOT) -> "Blu-ray"
            "WEB-DL" in c.quality.uppercase(Locale.ROOT) -> "WEB-DL"
            "WEBRIP" in c.quality.uppercase(Locale.ROOT) -> "WEBRip"
            c.quality.isNotBlank() -> c.quality.trim()
            c.kind.equals("direct", ignoreCase = true) -> "Direct Stream"
            c.kind.equals("nzb", ignoreCase = true) -> "Usenet Release"
            c.isP2pMagnet -> "PearTube Swarm"
            else -> "Release"
        }
    }
    val audioPart = listOf(c.audio.trim(), c.channels.trim())
        .filter { it.isNotBlank() }
        .joinToString(" ")
    return listOf(src, audioPart).filter { it.isNotBlank() }.joinToString(" · ")
}

private fun extractHostLabel(rawUrl: String): String {
    val trimmed = rawUrl.trim()
    if (trimmed.isBlank()) return ""
    return try {
        val uri = URI(trimmed)
        val host = uri.host?.takeIf { it.isNotBlank() } ?: return trimmed
        if (uri.port > 0) "$host:${uri.port}" else host
    } catch (_: Exception) {
        trimmed.removePrefix("https://").removePrefix("http://").substringBefore("/")
    }
}

// ============================================================================
// LUXURY EDITIONS SOURCES DECK (Infuse / Omni / MediaStorm)
// ============================================================================

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ExternalSourcesSheet(
    model: AppModel,
) {
    val searchState by model.externalSearchState.collectAsState()
    val externalConfig by model.externalConfig.collectAsState()
    val target = searchState.target ?: return
    val result = searchState.result
    val debridCount = externalConfig?.capabilities?.debridCount ?: 0
    val playableCandidates = remember(result) {
        result?.candidates.orEmpty().filterNot { it.rejected }
    }
    val rejectedCandidates = remember(result) {
        result?.candidates.orEmpty().filter { it.rejected }
    }
    var activeFilter by remember(target) { mutableStateOf(EditionFilter.All) }
    var showRejected by remember(target) { mutableStateOf(false) }

    val filteredCandidates = remember(playableCandidates, activeFilter) {
        when (activeFilter) {
            EditionFilter.All -> playableCandidates
            EditionFilter.Instant -> playableCandidates.filter { it.cached || it.kind.equals("direct", ignoreCase = true) }
            EditionFilter.Uhd -> playableCandidates.filter { candidateResolutionShort(it) == "4K" }
            EditionFilter.Hd -> playableCandidates.filter { candidateResolutionShort(it) == "1080p" }
            EditionFilter.Hdr -> playableCandidates.filter { candidateDynamicRange(it) != null }
            EditionFilter.P2p -> playableCandidates.filter { it.isP2pMagnet }
        }
    }
    val recommended = remember(playableCandidates) {
        playableCandidates.firstOrNull { it.cached || it.kind.equals("direct", ignoreCase = true) }
            ?: playableCandidates.firstOrNull()
    }

    ModalBottomSheet(
        onDismissRequest = { model.closeSourcesPicker() },
        containerColor = Bg,
        scrimColor = Bg.copy(alpha = 0.80f),
        dragHandle = null,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        modifier = Modifier.statusBarsPadding(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                .padding(horizontal = 18.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // Sheet header
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = "VIEWING EDITIONS",
                        color = Dim,
                        fontSize = 10.5.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 1.2.sp,
                    )
                    Text(
                        text = target.displayTitle,
                        color = Ink,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.4).sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(CardBg)
                        .semantics { contentDescription = "Refresh sources" }
                        .tactilePress(enabled = !searchState.busy) { model.refreshSourcesPicker() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(ReplayIcon, null, tint = Ink, modifier = Modifier.size(16.dp))
                }
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(CardBg)
                        .semantics { contentDescription = "Close sources" }
                        .tactilePress { model.closeSourcesPicker() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(CloseIcon, null, tint = Ink, modifier = Modifier.size(16.dp))
                }
            }

            if (searchState.busy) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(CardShape)
                        .background(CardBg)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    CircularProgressIndicator(color = Pearl, strokeWidth = 2.dp, modifier = Modifier.size(17.dp))
                    Text("Scanning PearTube swarm & indexers…", color = Ink, fontSize = 13.5.sp)
                }
            }

            searchState.error?.takeIf { it.isNotBlank() }?.let { err ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(CardShape)
                        .background(Danger.copy(alpha = 0.14f))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(text = err, color = Danger, fontSize = 13.sp)
                    CompactGlassPill(
                        text = "Open Patch Bay",
                        onClick = {
                            model.closeSourcesPicker()
                            model.pushScreen(Screen.Settings)
                        },
                    )
                }
            }

            if (result != null) {
                val hasPearTube = !result.peartube.isEmpty
                if (hasPearTube) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        EngravedSectionHeader(
                            index = "P2P",
                            title = "On Device & Swarm",
                            statusText = "${result.peartube.library.size + result.peartube.global.size} READY",
                            statusColor = Accent,
                        )
                        result.peartube.library.forEach { entry ->
                            PearTubeLibrarySourceRow(
                                entry = entry,
                                onPlay = {
                                    model.closeSourcesPicker()
                                    model.playEntry(entry)
                                },
                            )
                        }
                        result.peartube.global.forEach { hit ->
                            PearTubeGlobalSourceRow(
                                hit = hit,
                                onPlay = { model.playExternalGlobalHit(hit) },
                            )
                        }
                    }
                }

                if (playableCandidates.isNotEmpty()) {
                    // Sticky Quality Filter Rail
                    LazyRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        items(EditionFilter.entries) { filter ->
                            val selected = activeFilter == filter
                            Box(
                                modifier = Modifier
                                    .clip(PillShape)
                                    .background(if (selected) Pearl else CardBg)
                                    .tactilePress { activeFilter = filter }
                                    .padding(horizontal = 13.dp, vertical = 7.dp),
                            ) {
                                Text(
                                    text = filter.label,
                                    color = if (selected) PearlInk else Dim,
                                    fontSize = 12.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                )
                            }
                        }
                    }

                    // Recommended Edition Hero Card when viewing All
                    val topPick = if (activeFilter == EditionFilter.All) recommended else null
                    if (topPick != null) {
                        val localTorrentOnly = topPick.kind.equals("magnet", ignoreCase = true) &&
                            !topPick.cached && debridCount == 0
                        val canSaveRelay = result.homeRelayConfigured && !localTorrentOnly
                        ExternalCandidateRow(
                            candidate = topPick,
                            homeRelayConfigured = canSaveRelay,
                            resolving = searchState.resolvingCandidateId == topPick.id,
                            saving = searchState.savingCandidateId == topPick.id,
                            anyBusy = searchState.resolvingCandidateId != null || searchState.savingCandidateId != null,
                            onPlay = { model.playExternalCandidate(topPick) },
                            onCast = { model.castExternalCandidate(topPick) },
                            onSaveDefault = {
                                model.saveExternalCandidate(topPick, target = if (canSaveRelay) "relay" else "local")
                            },
                            onSaveLocal = if (canSaveRelay) {
                                { model.saveExternalCandidate(topPick, target = "local") }
                            } else {
                                null
                            },
                            recommended = true,
                        )
                    }

                    val rest = if (topPick != null) filteredCandidates.filterNot { it.id == topPick.id } else filteredCandidates
                    if (rest.isNotEmpty()) {
                        EngravedSectionHeader(
                            index = "EDITIONS",
                            title = if (topPick != null) "Other Releases" else activeFilter.label,
                            statusText = "${rest.size} FOUND",
                            statusColor = Dim,
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            rest.forEach { candidate ->
                                val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) &&
                                    !candidate.cached && debridCount == 0
                                val canSaveRelay = result.homeRelayConfigured && !localTorrentOnly
                                ExternalCandidateRow(
                                    candidate = candidate,
                                    homeRelayConfigured = canSaveRelay,
                                    resolving = searchState.resolvingCandidateId == candidate.id,
                                    saving = searchState.savingCandidateId == candidate.id,
                                    anyBusy = searchState.resolvingCandidateId != null || searchState.savingCandidateId != null,
                                    onPlay = { model.playExternalCandidate(candidate) },
                                    onCast = { model.castExternalCandidate(candidate) },
                                    onSaveDefault = {
                                        model.saveExternalCandidate(candidate, target = if (canSaveRelay) "relay" else "local")
                                    },
                                    onSaveLocal = if (canSaveRelay) {
                                        { model.saveExternalCandidate(candidate, target = "local") }
                                    } else {
                                        null
                                    },
                                )
                            }
                        }
                    } else if (topPick == null) {
                        Text(
                            text = "No releases match ${activeFilter.label}. Tap All to see every source.",
                            color = Dim,
                            fontSize = 13.sp,
                        )
                    }
                }

                if (!searchState.busy && !hasPearTube && playableCandidates.isEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .cardSurface(CardShape)
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text("No playable editions found", color = Ink, fontSize = 15.5.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            text = "Patch a Debrid provider or Stremio, Torznab, Newznab, Zilean, or Nyaa indexer in Settings for instant streams.",
                            color = Dim,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                        )
                        HeroPrimaryButton(
                            text = "Open Streaming Patch Bay",
                            icon = SettingsIcon,
                            shape = PillShape,
                            onClick = {
                                model.closeSourcesPicker()
                                model.pushScreen(Screen.Settings)
                            },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }

                if (rejectedCandidates.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(ControlShape)
                                .clickable { showRejected = !showRejected }
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "Filtered out (${rejectedCandidates.size})",
                                color = Dim,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.weight(1f),
                            )
                            Icon(
                                imageVector = if (showRejected) ChevronDownIcon else ChevronRightIcon,
                                contentDescription = null,
                                tint = Dim,
                                modifier = Modifier.size(17.dp),
                            )
                        }
                        if (showRejected) {
                            rejectedCandidates.forEach { candidate ->
                                val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) &&
                                    !candidate.cached && debridCount == 0
                                val canSaveRelay = result.homeRelayConfigured && !localTorrentOnly
                                ExternalCandidateRow(
                                    candidate = candidate,
                                    homeRelayConfigured = canSaveRelay,
                                    resolving = searchState.resolvingCandidateId == candidate.id,
                                    saving = searchState.savingCandidateId == candidate.id,
                                    anyBusy = searchState.resolvingCandidateId != null || searchState.savingCandidateId != null,
                                    onPlay = { model.playExternalCandidate(candidate) },
                                    onCast = { model.castExternalCandidate(candidate) },
                                    onSaveDefault = {
                                        model.saveExternalCandidate(candidate, target = if (canSaveRelay) "relay" else "local")
                                    },
                                    onSaveLocal = if (canSaveRelay) {
                                        { model.saveExternalCandidate(candidate, target = "local") }
                                    } else {
                                        null
                                    },
                                )
                            }
                        }
                    }
                }

                if (result.errors.isNotEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(CardShape)
                            .background(CardBg)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text("INDEXER NOTICES", color = Warn, fontSize = 10.5.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold)
                        result.errors.take(4).forEach { err ->
                            val line = listOfNotNull(err.indexer.takeIf { it.isNotBlank() }, err.message.takeIf { it.isNotBlank() }).joinToString(": ")
                            Text(text = line, color = Dim, fontSize = 11.5.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun PearTubeLibrarySourceRow(
    entry: Entry,
    onPlay: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .tactilePress(onClick = onPlay)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        ProviderMonogramBadge(code = "P2P", tint = Accent, size = 44.dp)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(entry.title, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            val meta = buildList {
                add(if (entry.local) "On Device" else "PearTube Swarm")
                if (entry.size > 0L) add(formatBytes(entry.size))
            }.joinToString(" · ")
            Text(meta, color = Accent, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
        }
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(Pearl),
            contentAlignment = Alignment.Center,
        ) {
            Icon(PlayIcon, "Play", tint = PearlInk, modifier = Modifier.size(18.dp))
        }
    }
}

@Composable
internal fun PearTubeGlobalSourceRow(
    hit: ExternalGlobalHit,
    onPlay: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .tactilePress(enabled = hit.magnetUrl.isNotBlank(), onClick = onPlay)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        ProviderMonogramBadge(code = "SWM", tint = BrandHover, size = 44.dp)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(hit.title.ifBlank { "PearTube Relay Hit" }, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            val meta = buildList {
                add("Global Relay")
                if (hit.size > 0L) add(formatBytes(hit.size))
            }.joinToString(" · ")
            Text(meta, color = Dim, fontSize = 11.5.sp)
        }
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(Pearl),
            contentAlignment = Alignment.Center,
        ) {
            Icon(PlayIcon, "Play", tint = PearlInk, modifier = Modifier.size(18.dp))
        }
    }
}

/**
 * Luxury Editions Card: 54x54dp engraved quality pillar (4K / DV) + synthesized human edition headline
 * + instant/P2P delivery signal, demoting raw release filename to a quiet monospace subline.
 */
@Composable
internal fun ExternalCandidateRow(
    candidate: ExternalCandidate,
    homeRelayConfigured: Boolean,
    resolving: Boolean,
    saving: Boolean,
    anyBusy: Boolean,
    onPlay: () -> Unit,
    onCast: (() -> Unit)? = null,
    onSaveDefault: () -> Unit,
    onSaveLocal: (() -> Unit)?,
    recommended: Boolean = false,
) {
    var showRawActions by remember(candidate.id) { mutableStateOf(false) }
    val resShort = remember(candidate) { candidateResolutionShort(candidate) }
    val hdrTag = remember(candidate) { candidateDynamicRange(candidate) }
    val headline = remember(candidate) { synthesizeEditionHeadline(candidate) }
    val cachedProvider = candidate.cachedProviders.firstOrNull() ?: candidate.cachedBy.firstOrNull()
    val deliverySignal = when {
        candidate.cached -> if (!cachedProvider.isNullOrBlank()) "Instant · $cachedProvider" else "Instant"
        candidate.kind.equals("direct", ignoreCase = true) -> "Direct"
        candidate.isP2pMagnet && candidate.relays > 0 -> "${candidate.relays} relays"
        candidate.isP2pMagnet -> "PearTube P2P"
        candidate.kind.equals("nzb", ignoreCase = true) -> "Usenet"
        candidate.seeders > 0 -> "${candidate.seeders} peers"
        else -> "Stream"
    }
    val deliveryColor = when {
        candidate.rejected -> Dim
        candidate.cached || candidate.kind.equals("direct", ignoreCase = true) -> Accent
        candidate.isP2pMagnet || candidate.kind.equals("nzb", ignoreCase = true) -> BrandHover
        else -> Dim
    }
    val specsLine = remember(candidate, cachedProvider) {
        buildList {
            if (candidate.sizeBytes > 0L) add(formatBytes(candidate.sizeBytes))
            if (candidate.codec.isNotBlank()) add(candidate.codec.uppercase(Locale.ROOT))
            val idx = candidate.indexers.firstOrNull { !it.equals("PearTube P2P", ignoreCase = true) }
            if (!idx.isNullOrBlank()) add(idx)
        }.joinToString(" · ")
    }

    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(shape)
            .then(
                if (recommended) Modifier.border(1.dp, Pearl.copy(alpha = 0.35f), shape)
                else Modifier,
            )
            .drawBehind {
                if (recommended) {
                    drawRect(
                        color = Accent,
                        topLeft = Offset.Zero,
                        size = Size(3.dp.toPx(), size.height),
                    )
                }
            }
            .tactilePress(enabled = !anyBusy, onClick = onPlay)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (recommended) {
            Text(
                text = "RECOMMENDED EDITION · TAP TO PLAY",
                color = Accent,
                fontSize = 10.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                letterSpacing = 1.0.sp,
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Engraved 54x54dp architectural quality pillar
            Column(
                modifier = Modifier
                    .size(54.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Bg)
                    .then(
                        if (resShort == "4K") Modifier.border(0.75.dp, Pearl.copy(alpha = 0.28f), RoundedCornerShape(12.dp))
                        else Modifier,
                    ),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Text(
                    text = resShort,
                    color = if (candidate.rejected) Dim else Ink,
                    fontSize = if (resShort.length <= 2) 15.sp else 12.sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = FontFamily.Monospace,
                )
                if (hdrTag != null) {
                    Text(
                        text = hdrTag,
                        color = Warn,
                        fontSize = 9.5.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace,
                    )
                }
            }

            // Center Edition Story
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(
                    text = headline,
                    color = if (candidate.rejected) Dim else Ink,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(Modifier.size(5.dp).clip(CircleShape).background(deliveryColor))
                    Text(
                        text = deliverySignal,
                        color = deliveryColor,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                    if (specsLine.isNotBlank()) {
                        Text(
                            text = "· $specsLine",
                            color = Dim,
                            fontSize = 11.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Text(
                    text = candidate.displayTitle,
                    color = Dim.copy(alpha = 0.70f),
                    fontSize = 10.5.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (candidate.rejected && candidate.rejectedReason.isNotBlank()) {
                    Text("Filtered: ${candidate.rejectedReason}", color = Warn, fontSize = 11.sp)
                }
            }

            // Trailing Play/Resolving indicator + More actions toggle
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(if (recommended) Pearl else CardBg),
                    contentAlignment = Alignment.Center,
                ) {
                    if (resolving) {
                        CircularProgressIndicator(
                            color = if (recommended) PearlInk else Pearl,
                            strokeWidth = 1.75.dp,
                            modifier = Modifier.size(15.dp),
                        )
                    } else {
                        Icon(
                            PlayIcon,
                            "Play",
                            tint = if (recommended) PearlInk else Pearl,
                            modifier = Modifier.size(17.dp),
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .clickable { showRawActions = !showRawActions }
                        .padding(horizontal = 4.dp, vertical = 2.dp),
                ) {
                    Icon(MoreVertIcon, "More options", tint = Dim, modifier = Modifier.size(16.dp))
                }
            }
        }

        if (showRawActions) {
            HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (onCast != null) {
                    CompactGlassPill(text = "Cast", icon = CastIcon, enabled = !anyBusy, onClick = onCast)
                }
                CompactGlassPill(
                    text = when {
                        saving -> "Saving…"
                        homeRelayConfigured -> "Save to Relay"
                        else -> "Save"
                    },
                    icon = if (saving) null else DownloadIcon,
                    busy = saving,
                    enabled = !anyBusy,
                    onClick = onSaveDefault,
                )
                if (onSaveLocal != null) {
                    CompactGlassPill(text = "Local", enabled = !anyBusy, onClick = onSaveLocal)
                }
            }
        }
    }
}

// ============================================================================
// MODULAR PATCH BAY SETTINGS + FAMILY DYNAMIC TRAYS
// ============================================================================

private sealed interface StreamingTrayState {
    data object PickDebrid : StreamingTrayState
    data class AddDebrid(val type: String) : StreamingTrayState
    data class EditDebrid(val index: Int, val item: ExternalDebridConfig) : StreamingTrayState
    data object PickIndexer : StreamingTrayState
    data class AddIndexer(val type: String) : StreamingTrayState
    data class EditIndexer(val index: Int, val item: ExternalIndexerConfig) : StreamingTrayState
    data object BitTorrent : StreamingTrayState
    data object Usenet : StreamingTrayState
    data object HomeRelay : StreamingTrayState
}

@Composable
fun ExternalStreamingSettingsSection(
    model: AppModel,
) {
    val account by model.externalDraftAccount.collectAsState()
    val tray = remember { mutableStateOf<StreamingTrayState?>(null) }
    LaunchedEffect(account) {
        // These two hold an item of the previous account.
        if (tray.value is StreamingTrayState.EditDebrid || tray.value is StreamingTrayState.EditIndexer) tray.value = null
    }
    // Another account drops the unsaved text, but the open tray stays.
    key(account) { ExternalStreamingSettings(model, tray) }
}

/** Reads the external config every 5 seconds while there is none and the app is on screen. */
@Composable
internal fun RetryExternalConfig(model: AppModel) {
    val config by model.externalConfig.collectAsState()
    if (config != null) return
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                delay(5_000)
                model.refreshAccountCopy()
            }
        }
    }
}

@Composable
private fun ExternalStreamingSettings(model: AppModel, tray: MutableState<StreamingTrayState?>) {
    RetryExternalConfig(model)
    val config by model.externalConfig.collectAsState()
    val appSettings by model.settings.collectAsState()
    val saving by model.externalConfigBusy.collectAsState()
    val busy = saving || config == null
    val configError by model.externalConfigError.collectAsState()
    val configMessage by model.externalConfigMessage.collectAsState()
    val testBusy by model.externalTestBusy.collectAsState()
    val testResult by model.externalTestResult.collectAsState()

    val current = config ?: ExternalStreamingConfig()
    // The form fields start from the last config of this account, so a restart of the engine keeps unsaved text.
    val lastConfig = remember { mutableStateOf(current) }
    LaunchedEffect(config) { config?.let { lastConfig.value = it } }
    val form = config ?: lastConfig.value
    val caps = current.capabilities
    val privateRouting = appSettings.privateRouting
    val clipboard = LocalClipboardManager.current

    var activeTray by tray
    var testingKey by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(testBusy) {
        if (!testBusy) testingKey = null
    }

    fun runTest(targetKey: String, kind: String, id: String? = null, cfg: JSONObject? = null) {
        testingKey = targetKey
        model.testExternalTarget(targetKey = targetKey, kind = kind, id = id, config = cfg)
    }

    fun saveDebridList(updated: List<ExternalDebridConfig>, addedNewKey: Pair<Int, String>? = null, msg: String) {
        val arr = JSONArray()
        updated.forEachIndexed { idx, item ->
            val overrideKey = if (addedNewKey?.first == idx) addedNewKey.second else null
            arr.put(item.toPatchJson(apiKey = overrideKey))
        }
        model.updateExternalConfig(JSONObject().put("debrid", arr), successMessage = msg)
    }

    fun saveIndexerList(updated: List<ExternalIndexerConfig>, addedNewKey: Pair<Int, String>? = null, msg: String) {
        val arr = JSONArray()
        updated.forEachIndexed { idx, item ->
            val overrideKey = if (addedNewKey?.first == idx) addedNewKey.second else null
            arr.put(item.toPatchJson(apiKey = overrideKey))
        }
        model.updateExternalConfig(JSONObject().put("indexers", arr), successMessage = msg)
    }

    fun saveUsenetServers(updated: List<ExternalUsenetServerConfig>, addedPass: Pair<Int, String>? = null, msg: String) {
        val arr = JSONArray()
        updated.forEachIndexed { idx, srv ->
            val overridePass = if (addedPass?.first == idx) addedPass.second else null
            arr.put(srv.toPatchJson(password = overridePass))
        }
        val usenetPatch = JSONObject()
            .put("servers", arr)
            .put("bridge", current.usenet.bridge.toPatchJson())
        model.updateExternalConfig(JSONObject().put("usenet", usenetPatch), successMessage = msg)
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(28.dp),
    ) {
        configError?.let {
            Text(
                text = it,
                color = Danger,
                fontSize = 12.5.sp,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(ControlShape)
                    .background(Danger.copy(alpha = 0.14f))
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            )
        }
        configMessage?.let {
            Text(
                text = it,
                color = Accent,
                fontSize = 12.5.sp,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(ControlShape)
                    .background(Accent.copy(alpha = 0.12f))
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            )
        }

        // --- 01 · DEBRID (Calm 1-Card Prompt when empty -> Illuminated Rack Modules + Header Add when populated) ---
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            EngravedSectionHeader(
                index = "01",
                title = "Debrid",
                statusText = if (current.debrid.isNotEmpty()) "${current.debrid.size} ACTIVE" else null,
                statusColor = Accent,
                trailing = if (current.debrid.isNotEmpty()) {
                    {
                        CompactAddHeaderPill(label = "+ Add") {
                            activeTray = StreamingTrayState.PickDebrid
                        }
                    }
                } else {
                    null
                },
            )

            if (current.debrid.isEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .cardSurface(CardShape)
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = "Connect a Debrid Service",
                            color = Ink,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = "Instant 4K cached streams via Real-Debrid, TorBox, AllDebrid, and more.",
                            color = Dim,
                            fontSize = 12.5.sp,
                            lineHeight = 17.5.sp,
                        )
                    }
                    HeroPrimaryButton(
                        text = "Connect Service",
                        icon = AddIcon,
                        shape = PillShape,
                        onClick = { activeTray = StreamingTrayState.PickDebrid },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
                    )
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    current.debrid.forEachIndexed { idx, provider ->
                        val targetKey = "debrid:${provider.id.ifBlank { idx.toString() }}"
                        val rowTest = testResult?.takeIf { it.first == targetKey }?.second
                        val keyDetail = listOfNotNull(
                            provider.apiKeyPreview.takeIf { it.isNotBlank() } ?: if (provider.hasApiKey) "KEY SAVED" else "NO KEY",
                            provider.baseUrl.takeIf { it.isNotBlank() }?.let(::extractHostLabel),
                        ).joinToString(" · ")
                        ActiveRackModule(
                            index = idx,
                            code = debridMonogram(provider.type),
                            accent = debridAccent(provider.type),
                            title = provider.displayName,
                            monoDetail = keyDetail,
                            testDetail = rowTest?.detail,
                            testOk = rowTest?.ok,
                            testing = testBusy && testingKey == targetKey,
                            onTest = { runTest(targetKey, "debrid", id = provider.id.ifBlank { null }) },
                            onConfigure = { activeTray = StreamingTrayState.EditDebrid(idx, provider) },
                        )
                    }
                }
            }
        }

        // --- 02 · INDEXERS (Clean P2P Row + Active Modules + Single Add Action) ---
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            EngravedSectionHeader(
                index = "02",
                title = "Indexers",
                statusText = if (current.indexers.isNotEmpty()) "${current.indexers.size} + P2P" else "P2P",
                statusColor = Accent,
                trailing = if (current.indexers.isNotEmpty()) {
                    {
                        CompactAddHeaderPill(label = "+ Add") {
                            activeTray = StreamingTrayState.PickIndexer
                        }
                    }
                } else {
                    null
                },
            )

            val effectiveShareMagnet = if (privateRouting) false else current.shareMagnetIndex
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .cardSurface(CardShape)
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ProviderMonogramBadge(code = "P2P", tint = if (privateRouting) Warn else Accent)
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("PearTube P2P Index", color = Ink, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        text = if (privateRouting) "Paused by 2-Hop Interlock" else "Built-in swarm magnet index",
                        color = if (privateRouting) Warn else Dim,
                        fontSize = 12.sp,
                    )
                }
                HardwareSwitch(
                    checked = effectiveShareMagnet,
                    enabled = !busy && !privateRouting,
                    onCheckedChange = { next ->
                        model.updateExternalConfig(
                            JSONObject().put("shareMagnetIndex", next),
                            successMessage = if (next) "P2P magnet indexing enabled." else "P2P magnet indexing paused.",
                        )
                    },
                )
            }

            if (current.indexers.isEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 44.dp)
                            .cardSurface(PillShape)
                            .tactilePress { activeTray = StreamingTrayState.PickIndexer }
                            .padding(horizontal = 12.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                    ) {
                        Icon(AddIcon, null, tint = Ink, modifier = Modifier.size(16.dp))
                        Text("Add Indexer", color = Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                    }
                    Row(
                        modifier = Modifier
                            .heightIn(min = 44.dp)
                            .cardSurface(PillShape)
                            .tactilePress(enabled = !busy) {
                                val hasNyaa = current.indexers.any { it.type.equals(IndexerProviderType.Nyaa.id, ignoreCase = true) }
                                if (!hasNyaa) {
                                    val nextItem = ExternalIndexerConfig(
                                        type = IndexerProviderType.Nyaa.id,
                                        name = "Nyaa",
                                        enabled = true,
                                        priority = current.indexers.size,
                                        url = "",
                                    )
                                    saveIndexerList(current.indexers + nextItem, msg = "Enabled Nyaa indexer.")
                                }
                            }
                            .padding(horizontal = 12.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(Modifier.size(6.dp).clip(CircleShape).background(Accent))
                        Text("Nyaa · 1-Tap", color = Ink, fontSize = 12.5.sp, fontWeight = FontWeight.Medium, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                    }
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    current.indexers.forEachIndexed { idx, indexer ->
                        val targetKey = "indexer:${indexer.id.ifBlank { idx.toString() }}"
                        val rowTest = testResult?.takeIf { it.first == targetKey }?.second
                        val hostLine = extractHostLabel(indexer.url).ifBlank {
                            if (indexer.type.equals(IndexerProviderType.Nyaa.id, ignoreCase = true)) "nyaa.si" else IndexerProviderType.labelFor(indexer.type)
                        }
                        val detail = listOfNotNull(
                            hostLine.takeIf { it.isNotBlank() },
                            if (indexer.hasApiKey) "KEY" else null,
                        ).joinToString(" · ")
                        ActiveRackModule(
                            index = idx,
                            code = indexerMonogram(indexer.type),
                            accent = indexerAccent(indexer.type),
                            title = indexer.displayName,
                            monoDetail = detail,
                            testDetail = rowTest?.detail,
                            testOk = rowTest?.ok,
                            testing = testBusy && testingKey == targetKey,
                            onTest = { runTest(targetKey, "indexer", id = indexer.id.ifBlank { null }) },
                            onConfigure = { activeTray = StreamingTrayState.EditIndexer(idx, indexer) },
                        )
                    }
                }
            }
        }

        // --- 03 · ENGINES & HANDOFF (Control Center 2-Up Hardware Tiles + Home Relay Strip) ---
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            EngravedSectionHeader(
                index = "03",
                title = "Engines & Handoff",
                statusText = if (caps.torrent.available || caps.torrentAvailable) "READY" else "STANDBY",
                statusColor = if (caps.torrent.available || caps.torrentAvailable) Accent else Dim,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                // BitTorrent Hardware Tile (with direct master toggle!)
                val btReady = caps.torrent.available || caps.torrentAvailable
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .cardSurface(CardShape)
                        .tactilePress { activeTray = StreamingTrayState.BitTorrent }
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        ProviderMonogramBadge(code = "BT", tint = if (btReady) Accent else Dim, size = 32.dp)
                        HardwareSwitch(
                            checked = current.torrent.enabled,
                            enabled = !busy,
                            activeTrackColor = Accent,
                            onCheckedChange = { next ->
                                val patch = JSONObject().put("torrent", current.torrent.copy(enabled = next).toPatchJson())
                                model.updateExternalConfig(patch, successMessage = if (next) "BitTorrent enabled." else "BitTorrent paused.")
                            },
                        )
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("BitTorrent", color = Ink, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            text = "${caps.torrent.activeTorrents} active · ${current.torrent.cacheMaxMb}M",
                            color = if (btReady) Accent else Dim,
                            fontSize = 11.5.sp,
                            fontFamily = FontFamily.Monospace,
                            style = TabularNumStyle,
                        )
                        Text("Tap to tune ›", color = Dim, fontSize = 11.sp)
                    }
                }

                // Usenet Hardware Tile
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .cardSurface(CardShape)
                        .tactilePress { activeTray = StreamingTrayState.Usenet }
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        ProviderMonogramBadge(code = "NZB", tint = if (caps.usenetReady) BrandHover else Dim, size = 32.dp)
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(if (caps.usenetReady) Accent else Line),
                        )
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("Usenet", color = Ink, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            text = when {
                                current.usenet.servers.isNotEmpty() -> "${current.usenet.servers.size} NNTP"
                                current.usenet.bridge.enabled -> current.usenet.bridge.type.uppercase(Locale.ROOT)
                                else -> "Off"
                            },
                            color = if (caps.usenetReady) BrandHover else Dim,
                            fontSize = 11.5.sp,
                            fontFamily = FontFamily.Monospace,
                            style = TabularNumStyle,
                        )
                        Text("Tap to patch ›", color = Dim, fontSize = 11.sp)
                    }
                }
            }

            // Full-width Home Relay Handoff bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .cardSurface(CardShape)
                    .tactilePress { activeTray = StreamingTrayState.HomeRelay }
                    .padding(horizontal = 14.dp, vertical = 13.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(if (caps.homeRelayConfigured) Accent else Line),
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Text("Home Relay Handoff", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        text = if (caps.homeRelayConfigured && current.homeRelay.url.isNotBlank()) {
                            "${extractHostLabel(current.homeRelay.url)} · Armed"
                        } else {
                            "Off · Save downloads directly on this phone"
                        },
                        color = if (caps.homeRelayConfigured) Accent else Dim,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(17.dp))
            }
        }

        // --- 04 · PLAYBACK RANKING ---
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            EngravedSectionHeader(
                index = "04",
                title = "Playback Ranking",
                statusText = current.ranking.maxResolution.uppercase(Locale.ROOT),
                statusColor = Dim,
            )
            val resIndex = EXTERNAL_MAX_RESOLUTIONS.indexOfFirst { it.equals(current.ranking.maxResolution, ignoreCase = true) }.coerceAtLeast(0)
            GlidingSegmentedRail(
                labels = EXTERNAL_MAX_RESOLUTIONS,
                selectedIndex = resIndex,
                onSelect = { idx ->
                    val chosen = EXTERNAL_MAX_RESOLUTIONS[idx]
                    val updatedRanking = current.ranking.copy(maxResolution = chosen).toPatchJson()
                    model.updateExternalConfig(JSONObject().put("ranking", updatedRanking), successMessage = "Max resolution set to $chosen.")
                },
                subtle = true,
            )
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .cardSurface(CardShape)
                    .padding(horizontal = 16.dp, vertical = 4.dp),
            ) {
                HardwareToggleLine(
                    title = "Prefer instant cached releases",
                    checked = current.ranking.preferCached,
                    enabled = !busy,
                    onToggle = { next ->
                        model.updateExternalConfig(JSONObject().put("ranking", current.ranking.copy(preferCached = next).toPatchJson()), null)
                    },
                )
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                HardwareToggleLine(
                    title = "Prefer HDR / Dolby Vision",
                    checked = current.ranking.preferHdr,
                    enabled = !busy,
                    onToggle = { next ->
                        model.updateExternalConfig(JSONObject().put("ranking", current.ranking.copy(preferHdr = next).toPatchJson()), null)
                    },
                )
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                HardwareToggleLine(
                    title = "Exclude CAM / TS releases",
                    checked = current.ranking.excludeCam,
                    enabled = !busy,
                    onToggle = { next ->
                        model.updateExternalConfig(JSONObject().put("ranking", current.ranking.copy(excludeCam = next).toPatchJson()), null)
                    },
                )
                if (privateRouting || current.allowExternalOverClearnet) {
                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    HardwareToggleLine(
                        title = "Allow external providers on Private Routing",
                        checked = current.allowExternalOverClearnet,
                        enabled = !busy,
                        onToggle = { next ->
                            model.updateExternalConfig(JSONObject().put("allowExternalOverClearnet", next), null)
                        },
                    )
                }
            }
        }
    }

    // ========================================================================
    // FAMILY-STYLE DYNAMIC INSTRUMENT TRAYS (1-tap Clipboard Paste + Live Test)
    // ========================================================================
    when (val tray = activeTray) {
        StreamingTrayState.PickDebrid -> {
            DynamicInstrumentTray(
                eyebrow = "DEBRID RESOLVER",
                title = "Choose a Service",
                onDismiss = { activeTray = null },
            ) {
                DebridProviderType.entries.chunked(2).forEach { pair ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        pair.forEach { pt ->
                            UnpatchedCartridgeSlot(
                                code = debridMonogram(pt.id),
                                label = pt.label,
                                onClick = { activeTray = StreamingTrayState.AddDebrid(pt.id) },
                                modifier = Modifier.weight(1f),
                            )
                        }
                        if (pair.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }

        StreamingTrayState.PickIndexer -> {
            DynamicInstrumentTray(
                eyebrow = "SIGNAL SOURCE",
                title = "Add an Indexer",
                onDismiss = { activeTray = null },
            ) {
                IndexerProviderType.entries.chunked(2).forEach { pair ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        pair.forEach { itype ->
                            val isNyaa = itype == IndexerProviderType.Nyaa
                            UnpatchedCartridgeSlot(
                                code = indexerMonogram(itype.id),
                                label = itype.label,
                                badgeHint = if (isNyaa) "1-TAP" else null,
                                onClick = {
                                    if (isNyaa) {
                                        if (!busy) {
                                            val hasNyaa = current.indexers.any { it.type.equals(IndexerProviderType.Nyaa.id, ignoreCase = true) }
                                            if (!hasNyaa) {
                                                val nextItem = ExternalIndexerConfig(
                                                    type = IndexerProviderType.Nyaa.id,
                                                    name = "Nyaa",
                                                    enabled = true,
                                                    priority = current.indexers.size,
                                                    url = "",
                                                )
                                                saveIndexerList(current.indexers + nextItem, msg = "Enabled Nyaa indexer.")
                                            }
                                            activeTray = null
                                        }
                                    } else {
                                        activeTray = StreamingTrayState.AddIndexer(itype.id)
                                    }
                                },
                                modifier = Modifier.weight(1f),
                            )
                        }
                        if (pair.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }

        is StreamingTrayState.AddDebrid -> {
            var selectedType by remember(tray) { mutableStateOf(tray.type) }
            var keyDraft by remember(tray) { mutableStateOf("") }
            var nameDraft by remember(tray) { mutableStateOf("") }
            var baseUrlDraft by remember(tray) { mutableStateOf("") }
            val debridTestKey = "debrid:new:$selectedType"
            val formTest = testResult?.takeIf { it.first == debridTestKey }?.second
            val isTesting = testBusy && testingKey == debridTestKey

            DynamicInstrumentTray(
                eyebrow = "DEBRID RESOLVER",
                title = "Patch ${DebridProviderType.labelFor(selectedType)}",
                onDismiss = { activeTray = null },
            ) {
                OutlinedTextField(
                    value = keyDraft,
                    onValueChange = { keyDraft = it },
                    singleLine = true,
                    label = { Text("API Key / Token") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CompactGlassPill(
                        text = "Paste key",
                        onClick = {
                            clipboard.getText()?.text?.trim()?.takeIf { it.isNotEmpty() }?.let { keyDraft = it }
                        },
                    )
                    CompactGlassPill(
                        text = if (isTesting) "Testing…" else "Test key",
                        busy = isTesting,
                        enabled = !testBusy && keyDraft.isNotBlank(),
                        onClick = {
                            val cfg = JSONObject().put("type", selectedType).put("apiKey", keyDraft.trim()).apply {
                                if (baseUrlDraft.isNotBlank()) put("baseUrl", baseUrlDraft.trim())
                            }
                            runTest(debridTestKey, "debrid", cfg = cfg)
                        },
                    )
                }
                OutlinedTextField(
                    value = nameDraft,
                    onValueChange = { nameDraft = it },
                    singleLine = true,
                    label = { Text("Label (optional)") },
                    placeholder = { Text(DebridProviderType.labelFor(selectedType)) },
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (selectedType == DebridProviderType.Torrin.id) {
                    OutlinedTextField(
                        value = baseUrlDraft,
                        onValueChange = { baseUrlDraft = it },
                        singleLine = true,
                        label = { Text("Base URL (optional)") },
                        placeholder = { Text("https://torrin.example.com") },
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                formTest?.let { res ->
                    Text(res.detail, color = if (res.ok) Accent else Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                }
                HeroPrimaryButton(
                    text = if (saving) "Saving…" else "Save ${DebridProviderType.labelFor(selectedType)}",
                    enabled = !busy && keyDraft.isNotBlank(),
                    shape = PillShape,
                    onClick = {
                        val nextItem = ExternalDebridConfig(
                            type = selectedType,
                            name = nameDraft.trim().ifBlank { DebridProviderType.labelFor(selectedType) },
                            enabled = true,
                            priority = current.debrid.size,
                            baseUrl = baseUrlDraft.trim(),
                        )
                        val updated = current.debrid + nextItem
                        saveDebridList(updated, updated.lastIndex to keyDraft.trim(), "Added ${nextItem.displayName}.")
                        activeTray = null
                    },
                    modifier = Modifier.fillMaxWidth().height(46.dp),
                )
            }
        }

        is StreamingTrayState.EditDebrid -> {
            val item = tray.item
            val targetKey = "debrid:${item.id.ifBlank { tray.index.toString() }}"
            val rowTest = testResult?.takeIf { it.first == targetKey }?.second
            val isTesting = testBusy && testingKey == targetKey
            DynamicInstrumentTray(
                eyebrow = DebridProviderType.labelFor(item.type),
                title = item.displayName,
                onDismiss = { activeTray = null },
            ) {
                Text(
                    text = item.apiKeyPreview.ifBlank { if (item.hasApiKey) "API Key saved" else "No key" },
                    color = Dim,
                    fontSize = 13.sp,
                    fontFamily = FontFamily.Monospace,
                )
                rowTest?.let { res ->
                    Text(res.detail, color = if (res.ok) Accent else Danger, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    HeroPrimaryButton(
                        text = if (isTesting) "Testing…" else "Test Connection",
                        enabled = !testBusy && !busy,
                        shape = PillShape,
                        onClick = { runTest(targetKey, "debrid", id = item.id.ifBlank { null }) },
                        modifier = Modifier.weight(1f),
                    )
                    CompactDangerPill(
                        text = "Remove",
                        enabled = !busy,
                        onClick = {
                            val next = current.debrid.filterIndexed { i, existing ->
                                if (item.id.isNotBlank()) existing.id != item.id else i != tray.index
                            }
                            saveDebridList(next, msg = "Removed ${item.displayName}.")
                            activeTray = null
                        },
                    )
                }
            }
        }

        is StreamingTrayState.AddIndexer -> {
            val typeObj = IndexerProviderType.fromId(tray.type) ?: IndexerProviderType.Stremio
            val needsUrl = typeObj != IndexerProviderType.Nyaa
            var nameDraft by remember(tray) { mutableStateOf("") }
            var urlDraft by remember(tray) { mutableStateOf("") }
            var keyDraft by remember(tray) { mutableStateOf("") }
            val indexerTestKey = "indexer:new:${typeObj.id}"
            val formTest = testResult?.takeIf { it.first == indexerTestKey }?.second
            val isTesting = testBusy && testingKey == indexerTestKey
            val canSave = !needsUrl || urlDraft.isNotBlank()

            DynamicInstrumentTray(
                eyebrow = "SIGNAL INDEXER",
                title = "Patch ${typeObj.label}",
                onDismiss = { activeTray = null },
            ) {
                OutlinedTextField(
                    value = urlDraft,
                    onValueChange = { urlDraft = it },
                    singleLine = true,
                    label = { Text(if (needsUrl) "Endpoint / Manifest URL" else "URL (optional, defaults to nyaa.si)") },
                    placeholder = { Text(typeObj.urlPlaceholder) },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CompactGlassPill(
                        text = "Paste URL",
                        onClick = {
                            clipboard.getText()?.text?.trim()?.takeIf { it.isNotEmpty() }?.let { urlDraft = it }
                        },
                    )
                    CompactGlassPill(
                        text = if (isTesting) "Testing…" else "Test URL",
                        busy = isTesting,
                        enabled = !testBusy && canSave,
                        onClick = {
                            val cfg = JSONObject()
                                .put("type", typeObj.id)
                                .put("url", urlDraft.trim().ifBlank { if (!needsUrl) "https://nyaa.si" else "" })
                                .apply { if (keyDraft.isNotBlank()) put("apiKey", keyDraft.trim()) }
                            runTest(indexerTestKey, "indexer", cfg = cfg)
                        },
                    )
                }
                OutlinedTextField(
                    value = nameDraft,
                    onValueChange = { nameDraft = it },
                    singleLine = true,
                    label = { Text("Name (optional)") },
                    placeholder = { Text(typeObj.label) },
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (typeObj == IndexerProviderType.Torznab || typeObj == IndexerProviderType.Newznab || typeObj == IndexerProviderType.Zilean) {
                    OutlinedTextField(
                        value = keyDraft,
                        onValueChange = { keyDraft = it },
                        singleLine = true,
                        label = { Text("API Key (optional)") },
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                formTest?.let { res ->
                    Text(res.detail, color = if (res.ok) Accent else Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                }
                HeroPrimaryButton(
                    text = if (saving) "Saving…" else "Save ${typeObj.label}",
                    enabled = !busy && canSave,
                    shape = PillShape,
                    onClick = {
                        val nextItem = ExternalIndexerConfig(
                            type = typeObj.id,
                            name = nameDraft.trim().ifBlank { typeObj.label },
                            enabled = true,
                            priority = current.indexers.size,
                            url = urlDraft.trim(),
                        )
                        val updated = current.indexers + nextItem
                        saveIndexerList(
                            updated = updated,
                            addedNewKey = keyDraft.trim().takeIf { it.isNotEmpty() }?.let { updated.lastIndex to it },
                            msg = "Added ${nextItem.displayName}.",
                        )
                        activeTray = null
                    },
                    modifier = Modifier.fillMaxWidth().height(46.dp),
                )
            }
        }

        is StreamingTrayState.EditIndexer -> {
            val item = tray.item
            val targetKey = "indexer:${item.id.ifBlank { tray.index.toString() }}"
            val rowTest = testResult?.takeIf { it.first == targetKey }?.second
            val isTesting = testBusy && testingKey == targetKey
            DynamicInstrumentTray(
                eyebrow = IndexerProviderType.labelFor(item.type),
                title = item.displayName,
                onDismiss = { activeTray = null },
            ) {
                Text(
                    text = item.url.ifBlank { "https://nyaa.si (default)" },
                    color = Dim,
                    fontSize = 12.5.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                rowTest?.let { res ->
                    Text(res.detail, color = if (res.ok) Accent else Danger, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    HeroPrimaryButton(
                        text = if (isTesting) "Testing…" else "Test Indexer",
                        enabled = !testBusy && !busy,
                        shape = PillShape,
                        onClick = { runTest(targetKey, "indexer", id = item.id.ifBlank { null }) },
                        modifier = Modifier.weight(1f),
                    )
                    CompactDangerPill(
                        text = "Remove",
                        enabled = !busy,
                        onClick = {
                            val next = current.indexers.filterIndexed { i, existing ->
                                if (item.id.isNotBlank()) existing.id != item.id else i != tray.index
                            }
                            saveIndexerList(next, msg = "Removed ${item.displayName}.")
                            activeTray = null
                        },
                    )
                }
            }
        }

        StreamingTrayState.BitTorrent -> {
            var enabled by remember(form.torrent) { mutableStateOf(form.torrent.enabled) }
            var cacheMb by remember(form.torrent) { mutableStateOf(form.torrent.cacheMaxMb.toString()) }
            var maxConn by remember(form.torrent) { mutableStateOf(form.torrent.maxConnections.toString()) }
            var seeding by remember(form.torrent) { mutableStateOf(form.torrent.seedingEnabled) }
            var dht by remember(form.torrent) { mutableStateOf(form.torrent.dhtEnabled) }
            var engineUrl by remember(form.torrent) { mutableStateOf(form.torrent.engineUrl) }
            val btTest = testResult?.takeIf { it.first == "torrent" }?.second

            DynamicInstrumentTray(
                eyebrow = "ENGINE TUNER",
                title = "Embedded BitTorrent",
                onDismiss = { activeTray = null },
            ) {
                HardwareToggleLine("Enable embedded engine", enabled, !busy) { enabled = it }
                HardwareToggleLine(
                    title = if (privateRouting) "BitTorrent DHT (Paused by 2-Hop)" else "Enable BitTorrent DHT",
                    checked = if (privateRouting) false else dht,
                    enabled = !busy && !privateRouting,
                    onToggle = { dht = it },
                )
                HardwareToggleLine("Seed cached pieces", seeding, !busy) { seeding = it }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = cacheMb,
                        onValueChange = { cacheMb = it.filter(Char::isDigit) },
                        singleLine = true,
                        label = { Text("Cache (MB)") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.weight(1f),
                    )
                    OutlinedTextField(
                        value = maxConn,
                        onValueChange = { maxConn = it.filter(Char::isDigit) },
                        singleLine = true,
                        label = { Text("Max Peers") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.weight(1f),
                    )
                }
                OutlinedTextField(
                    value = engineUrl,
                    onValueChange = { engineUrl = it },
                    singleLine = true,
                    label = { Text("External Engine URL (optional)") },
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                btTest?.let { res ->
                    Text(res.detail, color = if (res.ok) Accent else Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    HeroPrimaryButton(
                        text = if (saving) "Saving…" else "Save BitTorrent",
                        enabled = !busy,
                        shape = PillShape,
                        onClick = {
                            val nextCfg = current.torrent.copy(
                                enabled = enabled,
                                engineUrl = engineUrl.trim(),
                                cacheMaxMb = cacheMb.toIntOrNull() ?: current.torrent.cacheMaxMb,
                                maxConnections = maxConn.toIntOrNull() ?: current.torrent.maxConnections,
                                seedingEnabled = seeding,
                                dhtEnabled = dht,
                            ).clamped()
                            model.updateExternalConfig(JSONObject().put("torrent", nextCfg.toPatchJson()), "BitTorrent settings saved.")
                            activeTray = null
                        },
                        modifier = Modifier.weight(1f),
                    )
                    CompactGlassPill(
                        text = if (testBusy && testingKey == "torrent") "Testing…" else "Test",
                        busy = testBusy && testingKey == "torrent",
                        enabled = !testBusy,
                        onClick = {
                            runTest("torrent", "torrent", cfg = JSONObject().put("enabled", enabled).put("engineUrl", engineUrl.trim()))
                        },
                    )
                }
            }
        }

        StreamingTrayState.Usenet -> {
            var modeTab by remember { mutableStateOf(0) } // 0 = NNTP, 1 = Bridge
            var host by remember { mutableStateOf("") }
            var port by remember { mutableStateOf("563") }
            var user by remember { mutableStateOf("") }
            var pass by remember { mutableStateOf("") }
            var tls by remember { mutableStateOf(true) }
            var bridgeEnabled by remember(form.usenet.bridge) { mutableStateOf(form.usenet.bridge.enabled) }
            var bridgeType by remember(form.usenet.bridge) { mutableStateOf(form.usenet.bridge.type.ifBlank { "nzbdav" }) }
            var bridgeUrl by remember(form.usenet.bridge) { mutableStateOf(form.usenet.bridge.url) }
            var bridgeKey by remember { mutableStateOf("") }

            DynamicInstrumentTray(
                eyebrow = "USENET ENGINE",
                title = "NNTP & HTTP Bridge",
                onDismiss = { activeTray = null },
            ) {
                GlidingSegmentedRail(
                    labels = listOf("NNTP (${current.usenet.servers.size})", "HTTP Bridge"),
                    selectedIndex = modeTab,
                    onSelect = { modeTab = it },
                )
                if (modeTab == 0) {
                    current.usenet.servers.forEachIndexed { idx, srv ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(ControlShape)
                                .background(CardBg)
                                .padding(horizontal = 12.dp, vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(srv.displayName, color = Ink, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                                Text("${srv.host}:${srv.port} · ${if (srv.tls) "TLS" else "Plain"}", color = Dim, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                            }
                            CompactDangerPill("Remove", enabled = !busy) {
                                saveUsenetServers(current.usenet.servers.filterIndexed { i, _ -> i != idx }, msg = "Removed ${srv.displayName}.")
                            }
                        }
                    }
                    OutlinedTextField(value = host, onValueChange = { host = it }, singleLine = true, label = { Text("NNTP Host") }, shape = CardShape, colors = fieldColors(), modifier = Modifier.fillMaxWidth())
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(value = port, onValueChange = { port = it.filter(Char::isDigit) }, singleLine = true, label = { Text("Port") }, shape = CardShape, colors = fieldColors(), modifier = Modifier.weight(1f))
                        OutlinedTextField(value = user, onValueChange = { user = it }, singleLine = true, label = { Text("Username") }, shape = CardShape, colors = fieldColors(), modifier = Modifier.weight(1f))
                    }
                    OutlinedTextField(value = pass, onValueChange = { pass = it }, singleLine = true, label = { Text("Password") }, visualTransformation = PasswordVisualTransformation(), shape = CardShape, colors = fieldColors(), modifier = Modifier.fillMaxWidth())
                    HardwareToggleLine("Use TLS / SSL", tls, !busy) {
                        tls = it
                        if (port == "563" && !it) port = "119" else if (port == "119" && it) port = "563"
                    }
                    HeroPrimaryButton(
                        text = if (saving) "Saving…" else "Add NNTP Server",
                        enabled = !busy && host.isNotBlank(),
                        shape = PillShape,
                        onClick = {
                            val nextSrv = ExternalUsenetServerConfig(
                                name = host.trim(),
                                enabled = true,
                                host = host.trim(),
                                port = port.toIntOrNull()?.coerceIn(1, 65535) ?: 563,
                                tls = tls,
                                username = user.trim(),
                                connections = 4,
                            )
                            val updated = current.usenet.servers + nextSrv
                            saveUsenetServers(updated, pass.takeIf { it.isNotEmpty() }?.let { updated.lastIndex to it }, "Added ${nextSrv.displayName}.")
                            host = ""; user = ""; pass = ""
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    HardwareToggleLine("Enable HTTP Usenet bridge", bridgeEnabled, !busy) { bridgeEnabled = it }
                    GlidingSegmentedRail(
                        labels = USENET_BRIDGE_TYPES.map { it.uppercase(Locale.ROOT) },
                        selectedIndex = USENET_BRIDGE_TYPES.indexOf(bridgeType).coerceAtLeast(0),
                        onSelect = { bridgeType = USENET_BRIDGE_TYPES[it] },
                    )
                    OutlinedTextField(value = bridgeUrl, onValueChange = { bridgeUrl = it }, singleLine = true, label = { Text("Bridge URL") }, shape = CardShape, colors = fieldColors(), modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(
                        value = bridgeKey,
                        onValueChange = { bridgeKey = it },
                        singleLine = true,
                        label = { Text("Bridge API Key") },
                        placeholder = { Text(if (current.usenet.bridge.hasApiKey) "Saved on this device" else "Enter API key") },
                        visualTransformation = PasswordVisualTransformation(),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    HeroPrimaryButton(
                        text = if (saving) "Saving…" else "Save Bridge",
                        enabled = !busy,
                        shape = PillShape,
                        onClick = {
                            val srvArr = JSONArray().apply { current.usenet.servers.forEach { put(it.toPatchJson()) } }
                            val bPatch = current.usenet.bridge.copy(enabled = bridgeEnabled, type = bridgeType, url = bridgeUrl.trim())
                                .toPatchJson(apiKey = bridgeKey.trim().takeIf { it.isNotEmpty() })
                            model.updateExternalConfig(JSONObject().put("usenet", JSONObject().put("servers", srvArr).put("bridge", bPatch)), "Usenet bridge saved.")
                            activeTray = null
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }

        StreamingTrayState.HomeRelay -> {
            val savedUrl = current.homeRelay.url
            var enabled by remember(form.homeRelay.enabled) { mutableStateOf(form.homeRelay.enabled) }
            // What the person typed. Null: the field follows the saved address.
            var draft by remember { mutableStateOf<String?>(null) }
            val url = draft ?: savedUrl
            val edited = url.trim() != savedUrl.trim()
            LaunchedEffect(draft, savedUrl) { if (!edited && config != null) draft = null }
            var token by remember { mutableStateOf("") }
            val hrTest = testResult?.takeIf { it.first == "homeRelay" }?.second

            DynamicInstrumentTray(
                eyebrow = "REMOTE DOWNLOADS",
                title = "Home Relay Handoff",
                onDismiss = { activeTray = null },
            ) {
                HardwareToggleLine("Delegate saves to Home Relay", enabled, !busy) { enabled = it }
                OutlinedTextField(
                    value = url,
                    onValueChange = { draft = it },
                    singleLine = true,
                    label = { Text("Home Relay URL") },
                    placeholder = { Text("http://192.168.1.20:8174") },
                    supportingText = {
                        Text("With a URL set, this device also connects directly to that relay when both are at home.")
                    },
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = token,
                    onValueChange = { token = it },
                    singleLine = true,
                    label = { Text("Owner API Token (optional)") },
                    placeholder = { Text(if (current.homeRelay.hasApiToken) "Saved on this device" else "Leave blank if local") },
                    visualTransformation = PasswordVisualTransformation(),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                hrTest?.let { res ->
                    Text(res.detail, color = if (res.ok) Accent else Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    HeroPrimaryButton(
                        text = if (saving) "Saving…" else "Save Home Relay",
                        enabled = !busy,
                        shape = PillShape,
                        onClick = {
                            val hrPatch = current.homeRelay.copy(enabled = enabled, url = url.trim())
                                .toPatchJson(apiToken = token.trim().takeIf { it.isNotEmpty() })
                            model.updateExternalConfig(JSONObject().put("homeRelay", hrPatch), "Home Relay settings saved.")
                            activeTray = null
                        },
                        modifier = Modifier.weight(1f),
                    )
                    CompactGlassPill(
                        text = if (testBusy && testingKey == "homeRelay") "Testing…" else "Test",
                        busy = testBusy && testingKey == "homeRelay",
                        enabled = !testBusy && url.isNotBlank(),
                        onClick = {
                            val cfg = JSONObject().put("url", url.trim()).apply { if (token.isNotBlank()) put("apiToken", token.trim()) }
                            runTest("homeRelay", "homeRelay", cfg = cfg)
                        },
                    )
                }
                // A tap acts on the saved relay, so the switch waits while the field shows another address.
                AccountCopySwitch(model, current.homeRelay, enabled = !busy && !edited)
            }
        }

        null -> Unit
    }
}

/**
 * Shows the account copy state that the engine reports. Hidden on an older engine, and without a saved relay
 * unless a removal still runs. A removal can wait for ever for a lost relay, so a new relay can be turned on
 * during it.
 */
@Composable
internal fun AccountCopySwitch(model: AppModel, relay: ExternalHomeRelayConfig, enabled: Boolean) {
    val state = relay.accountCopy ?: return
    if (relay.url.isBlank() && state != AccountCopyState.REMOVING) return
    val copyBusy by model.accountCopyBusy.collectAsState()
    val error by model.accountCopyError.collectAsState()
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(lifecycle) {
        // Outside the repeated block: a return to the app keeps an error that the person has not seen.
        model.clearAccountCopyError()
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                model.refreshAccountCopy()
                delay(5_000)
            }
        }
    }
    HardwareToggleLine(
        title = "Keep my account in sync through this relay",
        checked = state == AccountCopyState.ON,
        enabled = enabled && !copyBusy && relay.url.isNotBlank(),
        subtitle = if (state == AccountCopyState.REMOVING) {
            "The relay may still have a copy of your account."
        } else {
            "Your devices can sync while the others are off. The relay cannot read your account."
        },
        onToggle = model::setAccountCopy,
    )
    error?.let { Text(it, color = Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium) }
}

@Composable
internal fun HardwareToggleLine(
    title: String,
    checked: Boolean,
    enabled: Boolean = true,
    subtitle: String? = null,
    onToggle: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled) { onToggle(!checked) }
            .padding(vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = if (enabled) Ink else Dim, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, color = Dim, fontSize = 12.sp, lineHeight = 16.sp)
            }
        }
        HardwareSwitch(checked = checked, enabled = enabled, onCheckedChange = onToggle)
    }
}

@Composable
private fun CompactGlassPill(
    text: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector? = null,
    busy: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .clip(PillShape)
            .background(CardBg)
            .tactilePress(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (busy) {
            CircularProgressIndicator(color = Ink, strokeWidth = 1.75.dp, modifier = Modifier.size(13.dp))
        } else if (icon != null) {
            Icon(icon, null, tint = if (enabled) Ink else Dim, modifier = Modifier.size(14.dp))
        }
        Text(
            text = text,
            color = if (enabled) Ink else Dim,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
        )
    }
}

@Composable
private fun CompactAddHeaderPill(
    label: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(CardElevated)
            .tactilePress(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = Ink,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun CompactDangerPill(
    text: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(Danger.copy(alpha = 0.14f))
            .tactilePress(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = if (enabled) Danger else Dim,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}
