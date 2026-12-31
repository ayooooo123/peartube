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
import androidx.compose.foundation.layout.statusBarsPadding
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
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.DebridProviderType
import com.peartube.app.EXTERNAL_MAX_RESOLUTIONS
import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalDebridConfig
import com.peartube.app.ExternalGlobalHit
import com.peartube.app.ExternalIndexerConfig
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.ExternalTestResult
import com.peartube.app.ExternalUsenetServerConfig
import com.peartube.app.IndexerProviderType
import com.peartube.app.Screen
import com.peartube.shared.formatBytes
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
    val combined = "${c.hdr} ${c.badges.joinToString(" ")}".uppercase(Locale.ROOT)
    return when {
        "DV" in combined || "DOLBY VISION" in combined -> "DV"
        "HDR10+" in combined -> "HDR10+"
        "HDR" in combined -> "HDR"
        "HLG" in combined -> "HLG"
        else -> null
    }
}

private fun synthesizeEditionHeadline(c: ExternalCandidate): String {
    val q = c.quality.uppercase(Locale.ROOT)
    val src = c.source.trim().ifBlank {
        when {
            "REMUX" in q -> "Blu-ray Remux"
            "BLURAY" in q || "BLU-RAY" in q -> "Blu-ray"
            "WEB-DL" in q -> "WEB-DL"
            "WEBRIP" in q -> "WEBRip"
            c.quality.isNotBlank() -> c.quality.trim()
            c.kind.equals("direct", ignoreCase = true) -> "Direct Stream"
            c.kind.equals("nzb", ignoreCase = true) -> "Usenet Release"
            c.isP2pMagnet -> "PearTube Swarm"
            else -> "Release"
        }
    }
    val audioPart = listOf(c.audio.trim(), c.channels.trim()).filter { it.isNotBlank() }.joinToString(" ")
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

private fun <T> buildPatchArray(items: List<T>, overrideSecret: Pair<Int, String>?, toJson: (T, String?) -> JSONObject): JSONArray =
    JSONArray().apply {
        items.forEachIndexed { idx, item ->
            put(toJson(item, if (overrideSecret?.first == idx) overrideSecret.second else null))
        }
    }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ExternalSourcesSheet(model: AppModel) {
    val searchState by model.externalSearchState.collectAsState()
    val externalConfig by model.externalConfig.collectAsState()
    val target = searchState.target ?: return
    val result = searchState.result
    val debridCount = externalConfig?.capabilities?.debridCount ?: 0
    val playableCandidates = remember(result) { result?.candidates.orEmpty().filterNot { it.rejected } }
    val rejectedCandidates = remember(result) { result?.candidates.orEmpty().filter { it.rejected } }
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

    @Composable
    fun CandidateRowBound(candidate: ExternalCandidate, recommended: Boolean = false) {
        val res = result ?: return
        val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) && !candidate.cached && debridCount == 0
        val canSaveRelay = res.homeRelayConfigured && !localTorrentOnly
        ExternalCandidateRow(
            candidate = candidate,
            homeRelayConfigured = canSaveRelay,
            resolving = searchState.resolvingCandidateId == candidate.id,
            saving = searchState.savingCandidateId == candidate.id,
            anyBusy = searchState.resolvingCandidateId != null || searchState.savingCandidateId != null,
            onPlay = { model.playExternalCandidate(candidate) },
            onCast = { model.castExternalCandidate(candidate) },
            onSaveDefault = { model.saveExternalCandidate(candidate, target = if (canSaveRelay) "relay" else "local") },
            onSaveLocal = if (canSaveRelay) {
                { model.saveExternalCandidate(candidate, target = "local") }
            } else null,
            recommended = recommended,
        )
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
                SheetCircleAction(ReplayIcon, "Refresh sources", enabled = !searchState.busy) { model.refreshSourcesPicker() }
                SheetCircleAction(CloseIcon, "Close sources") { model.closeSourcesPicker() }
            }

            if (searchState.busy) {
                Row(
                    modifier = Modifier.fillMaxWidth().clip(CardShape).background(CardBg).padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    CircularProgressIndicator(color = Pearl, strokeWidth = 2.dp, modifier = Modifier.size(17.dp))
                    Text("Scanning PearTube swarm & indexers…", color = Ink, fontSize = 13.5.sp)
                }
            }

            searchState.error?.takeIf { it.isNotBlank() }?.let { err ->
                Column(
                    modifier = Modifier.fillMaxWidth().clip(CardShape).background(Danger.copy(alpha = 0.14f)).padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(err, color = Danger, fontSize = 13.sp)
                    CompactGlassPill("Open Patch Bay") {
                        model.closeSourcesPicker()
                        model.pushScreen(Screen.Settings)
                    }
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
                            PearTubeLibrarySourceRow(entry) {
                                model.closeSourcesPicker()
                                model.playEntry(entry)
                            }
                        }
                        result.peartube.global.forEach { hit ->
                            PearTubeGlobalSourceRow(hit) { model.playExternalGlobalHit(hit) }
                        }
                    }
                }

                if (playableCandidates.isNotEmpty()) {
                    LazyRow(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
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

                    val topPick = if (activeFilter == EditionFilter.All) recommended else null
                    if (topPick != null) CandidateRowBound(topPick, recommended = true)

                    val rest = if (topPick != null) filteredCandidates.filterNot { it.id == topPick.id } else filteredCandidates
                    if (rest.isNotEmpty()) {
                        EngravedSectionHeader(
                            index = "EDITIONS",
                            title = if (topPick != null) "Other Releases" else activeFilter.label,
                            statusText = "${rest.size} FOUND",
                            statusColor = Dim,
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            rest.forEach { CandidateRowBound(it) }
                        }
                    } else if (topPick == null) {
                        Text("No releases match ${activeFilter.label}. Tap All to see every source.", color = Dim, fontSize = 13.sp)
                    }
                }

                if (!searchState.busy && !hasPearTube && playableCandidates.isEmpty()) {
                    Column(
                        modifier = Modifier.fillMaxWidth().cardSurface(CardShape).padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text("No playable editions found", color = Ink, fontSize = 15.5.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            "Patch a Debrid provider or Stremio, Torznab, Newznab, Zilean, or Nyaa indexer in Settings for instant streams.",
                            color = Dim, fontSize = 13.sp, lineHeight = 18.sp,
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
                            modifier = Modifier.fillMaxWidth().clip(ControlShape).clickable { showRejected = !showRejected }.padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("Filtered out (${rejectedCandidates.size})", color = Dim, fontSize = 12.5.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                            Icon(if (showRejected) ChevronDownIcon else ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(17.dp))
                        }
                        if (showRejected) rejectedCandidates.forEach { CandidateRowBound(it) }
                    }
                }

                if (result.errors.isNotEmpty()) {
                    Column(
                        modifier = Modifier.fillMaxWidth().clip(CardShape).background(CardBg).padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text("INDEXER NOTICES", color = Warn, fontSize = 10.5.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold)
                        result.errors.take(4).forEach { err ->
                            val line = listOfNotNull(err.indexer.takeIf { it.isNotBlank() }, err.message.takeIf { it.isNotBlank() }).joinToString(": ")
                            Text(line, color = Dim, fontSize = 11.5.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SheetCircleAction(icon: ImageVector, description: String, enabled: Boolean = true, onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(CardBg)
            .semantics { contentDescription = description }
            .tactilePress(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, null, tint = Ink, modifier = Modifier.size(16.dp))
    }
}

@Composable
private fun PearTubeSourceRowShell(
    code: String,
    tint: Color,
    title: String,
    meta: String,
    metaColor: Color,
    metaWeight: FontWeight = FontWeight.Normal,
    enabled: Boolean = true,
    onPlay: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .tactilePress(enabled = enabled, onClick = onPlay)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        ProviderMonogramBadge(code = code, tint = tint, size = 44.dp)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(meta, color = metaColor, fontSize = 11.5.sp, fontWeight = metaWeight)
        }
        Box(modifier = Modifier.size(34.dp).clip(CircleShape).background(Pearl), contentAlignment = Alignment.Center) {
            Icon(PlayIcon, "Play", tint = PearlInk, modifier = Modifier.size(18.dp))
        }
    }
}

@Composable
internal fun PearTubeLibrarySourceRow(entry: Entry, onPlay: () -> Unit) {
    val meta = listOfNotNull(
        if (entry.local) "On Device" else "PearTube Swarm",
        entry.size.takeIf { it > 0L }?.let { formatBytes(it) },
    ).joinToString(" · ")
    PearTubeSourceRowShell("P2P", Accent, entry.title, meta, Accent, FontWeight.Medium, onPlay = onPlay)
}

@Composable
internal fun PearTubeGlobalSourceRow(hit: ExternalGlobalHit, onPlay: () -> Unit) {
    val meta = listOfNotNull("Global Relay", hit.size.takeIf { it > 0L }?.let { formatBytes(it) }).joinToString(" · ")
    PearTubeSourceRowShell(
        "SWM", BrandHover, hit.title.ifBlank { "PearTube Relay Hit" }, meta, Dim,
        enabled = hit.magnetUrl.isNotBlank(), onPlay = onPlay,
    )
}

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
            candidate.indexers.firstOrNull { !it.equals("PearTube P2P", ignoreCase = true) }?.takeIf { it.isNotBlank() }?.let(::add)
        }.joinToString(" · ")
    }

    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(shape)
            .then(if (recommended) Modifier.border(1.dp, Pearl.copy(alpha = 0.35f), shape) else Modifier)
            .drawBehind {
                if (recommended) drawRect(color = Accent, topLeft = Offset.Zero, size = Size(3.dp.toPx(), size.height))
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
            Column(
                modifier = Modifier
                    .size(54.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Bg)
                    .then(if (resShort == "4K") Modifier.border(0.75.dp, Pearl.copy(alpha = 0.28f), RoundedCornerShape(12.dp)) else Modifier),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Text(resShort, color = if (candidate.rejected) Dim else Ink, fontSize = if (resShort.length <= 2) 15.sp else 12.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace)
                if (hdrTag != null) Text(hdrTag, color = Warn, fontSize = 9.5.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace)
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(headline, color = if (candidate.rejected) Dim else Ink, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(Modifier.size(5.dp).clip(CircleShape).background(deliveryColor))
                    Text(deliverySignal, color = deliveryColor, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                    if (specsLine.isNotBlank()) Text("· $specsLine", color = Dim, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Text(candidate.displayTitle, color = Dim.copy(alpha = 0.70f), fontSize = 10.5.sp, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (candidate.rejected && candidate.rejectedReason.isNotBlank()) {
                    Text("Filtered: ${candidate.rejectedReason}", color = Warn, fontSize = 11.sp)
                }
            }
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Box(
                    modifier = Modifier.size(34.dp).clip(CircleShape).background(if (recommended) Pearl else CardBg),
                    contentAlignment = Alignment.Center,
                ) {
                    if (resolving) {
                        CircularProgressIndicator(color = if (recommended) PearlInk else Pearl, strokeWidth = 1.75.dp, modifier = Modifier.size(15.dp))
                    } else {
                        Icon(PlayIcon, "Play", tint = if (recommended) PearlInk else Pearl, modifier = Modifier.size(17.dp))
                    }
                }
                Box(modifier = Modifier.clip(PillShape).clickable { showRawActions = !showRawActions }.padding(horizontal = 4.dp, vertical = 2.dp)) {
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
                if (onCast != null) CompactGlassPill("Cast", CastIcon, enabled = !anyBusy, onClick = onCast)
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
                if (onSaveLocal != null) CompactGlassPill("Local", enabled = !anyBusy, onClick = onSaveLocal)
            }
        }
    }
}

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
private fun TrayTextField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    modifier: Modifier = Modifier.fillMaxWidth(),
    placeholder: String? = null,
    supportingText: String? = null,
    password: Boolean = false,
    keyboardType: KeyboardType = if (password) KeyboardType.Password else KeyboardType.Text,
    noAutoCorrect: Boolean = password || keyboardType == KeyboardType.Uri,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        singleLine = true,
        label = { Text(label) },
        placeholder = placeholder?.let { { Text(it) } },
        supportingText = supportingText?.let { { Text(it) } },
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = if (noAutoCorrect) {
            KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = keyboardType)
        } else {
            KeyboardOptions(keyboardType = keyboardType)
        },
        shape = CardShape,
        colors = fieldColors(),
        modifier = modifier,
    )
}

@Composable
private fun <T> ProviderPickerTray(
    eyebrow: String,
    title: String,
    items: List<T>,
    code: (T) -> String,
    label: (T) -> String,
    badgeHint: (T) -> String? = { null },
    onDismiss: () -> Unit,
    onSelect: (T) -> Unit,
) {
    DynamicInstrumentTray(eyebrow = eyebrow, title = title, onDismiss = onDismiss) {
        items.chunked(2).forEach { pair ->
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                pair.forEach { entry ->
                    UnpatchedCartridgeSlot(
                        code = code(entry),
                        label = label(entry),
                        badgeHint = badgeHint(entry),
                        onClick = { onSelect(entry) },
                        modifier = Modifier.weight(1f),
                    )
                }
                if (pair.size == 1) Spacer(Modifier.weight(1f))
            }
        }
    }
}

@Composable
private fun ProviderEditTray(
    eyebrow: String,
    title: String,
    monoSubtitle: String,
    rowTest: ExternalTestResult?,
    isTesting: Boolean,
    testBusy: Boolean,
    busy: Boolean,
    testLabel: String,
    onTest: () -> Unit,
    onRemove: () -> Unit,
    onDismiss: () -> Unit,
) {
    DynamicInstrumentTray(eyebrow = eyebrow, title = title, onDismiss = onDismiss) {
        Text(monoSubtitle, color = Dim, fontSize = 12.5.sp, fontFamily = FontFamily.Monospace, maxLines = 2, overflow = TextOverflow.Ellipsis)
        rowTest?.let { res ->
            Text(res.detail, color = if (res.ok) Accent else Danger, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            HeroPrimaryButton(
                text = if (isTesting) "Testing…" else testLabel,
                enabled = !testBusy && !busy,
                shape = PillShape,
                onClick = onTest,
                modifier = Modifier.weight(1f),
            )
            CompactDangerPill("Remove", enabled = !busy, onClick = onRemove)
        }
    }
}

@Composable
private fun ConfigStatusBanner(text: String, tint: Color, bgAlpha: Float) {
    Text(
        text = text,
        color = tint,
        fontSize = 12.5.sp,
        modifier = Modifier.fillMaxWidth().clip(ControlShape).background(tint.copy(alpha = bgAlpha)).padding(horizontal = 14.dp, vertical = 10.dp),
    )
}

@Composable
fun ExternalStreamingSettingsSection(model: AppModel) {
    val config by model.externalConfig.collectAsState()
    val appSettings by model.settings.collectAsState()
    val busy by model.externalConfigBusy.collectAsState()
    val configError by model.externalConfigError.collectAsState()
    val configMessage by model.externalConfigMessage.collectAsState()
    val testBusy by model.externalTestBusy.collectAsState()
    val testResult by model.externalTestResult.collectAsState()

    val current = config ?: ExternalStreamingConfig()
    val caps = current.capabilities
    val privateRouting = appSettings.privateRouting
    val clipboard = LocalClipboardManager.current

    var activeTray by remember { mutableStateOf<StreamingTrayState?>(null) }
    var testingKey by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(testBusy) { if (!testBusy) testingKey = null }

    fun runTest(targetKey: String, kind: String, id: String? = null, cfg: JSONObject? = null) {
        testingKey = targetKey
        model.testExternalTarget(targetKey = targetKey, kind = kind, id = id, config = cfg)
    }

    fun saveDebridList(updated: List<ExternalDebridConfig>, addedNewKey: Pair<Int, String>? = null, msg: String) {
        val arr = buildPatchArray(updated, addedNewKey) { item, key -> item.toPatchJson(apiKey = key) }
        model.updateExternalConfig(JSONObject().put("debrid", arr), successMessage = msg)
    }

    fun saveIndexerList(updated: List<ExternalIndexerConfig>, addedNewKey: Pair<Int, String>? = null, msg: String) {
        val arr = buildPatchArray(updated, addedNewKey) { item, key -> item.toPatchJson(apiKey = key) }
        model.updateExternalConfig(JSONObject().put("indexers", arr), successMessage = msg)
    }

    fun saveUsenetServers(updated: List<ExternalUsenetServerConfig>, addedPass: Pair<Int, String>? = null, msg: String) {
        val arr = buildPatchArray(updated, addedPass) { srv, pass -> srv.toPatchJson(password = pass) }
        val usenetPatch = JSONObject().put("servers", arr).put("bridge", current.usenet.bridge.toPatchJson())
        model.updateExternalConfig(JSONObject().put("usenet", usenetPatch), successMessage = msg)
    }

    fun enableNyaaOneTap() {
        val hasNyaa = current.indexers.any { it.type.equals(IndexerProviderType.Nyaa.id, ignoreCase = true) }
        if (!hasNyaa) {
            val nextItem = ExternalIndexerConfig(type = IndexerProviderType.Nyaa.id, name = "Nyaa", enabled = true, priority = current.indexers.size)
            saveIndexerList(current.indexers + nextItem, msg = "Enabled Nyaa indexer.")
        }
    }

    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(28.dp)) {
        configError?.let { ConfigStatusBanner(it, Danger, 0.14f) }
        configMessage?.let { ConfigStatusBanner(it, Accent, 0.12f) }

        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            EngravedSectionHeader(
                index = "01",
                title = "Debrid",
                statusText = if (current.debrid.isNotEmpty()) "${current.debrid.size} ACTIVE" else null,
                statusColor = Accent,
                trailing = if (current.debrid.isNotEmpty()) {
                    { CompactAddHeaderPill("+ Add") { activeTray = StreamingTrayState.PickDebrid } }
                } else null,
            )

            if (current.debrid.isEmpty()) {
                Column(modifier = Modifier.fillMaxWidth().cardSurface(CardShape).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("Connect a Debrid Service", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        Text("Instant 4K cached streams via Real-Debrid, TorBox, AllDebrid, and more.", color = Dim, fontSize = 12.5.sp, lineHeight = 17.5.sp)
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

        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            EngravedSectionHeader(
                index = "02",
                title = "Indexers",
                statusText = if (current.indexers.isNotEmpty()) "${current.indexers.size} + P2P" else "P2P",
                statusColor = Accent,
                trailing = if (current.indexers.isNotEmpty()) {
                    { CompactAddHeaderPill("+ Add") { activeTray = StreamingTrayState.PickIndexer } }
                } else null,
            )

            Row(
                modifier = Modifier.fillMaxWidth().cardSurface(CardShape).padding(horizontal = 16.dp, vertical = 14.dp),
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
                    checked = if (privateRouting) false else current.shareMagnetIndex,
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
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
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
                            .tactilePress(enabled = !busy) { enableNyaaOneTap() }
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
                        val detail = listOfNotNull(hostLine.takeIf { it.isNotBlank() }, if (indexer.hasApiKey) "KEY" else null).joinToString(" · ")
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

        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            val btReady = caps.torrent.available || caps.torrentAvailable
            EngravedSectionHeader(
                index = "03",
                title = "Engines & Handoff",
                statusText = if (btReady) "READY" else "STANDBY",
                statusColor = if (btReady) Accent else Dim,
            )

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Column(
                    modifier = Modifier.weight(1f).cardSurface(CardShape).tactilePress { activeTray = StreamingTrayState.BitTorrent }.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        ProviderMonogramBadge(code = "BT", tint = if (btReady) Accent else Dim, size = 32.dp)
                        HardwareSwitch(
                            checked = current.torrent.enabled,
                            enabled = !busy,
                            activeTrackColor = Accent,
                            onCheckedChange = { next ->
                                model.updateExternalConfig(
                                    JSONObject().put("torrent", current.torrent.copy(enabled = next).toPatchJson()),
                                    successMessage = if (next) "BitTorrent enabled." else "BitTorrent paused.",
                                )
                            },
                        )
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("BitTorrent", color = Ink, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold)
                        Text("${caps.torrent.activeTorrents} active · ${current.torrent.cacheMaxMb}M", color = if (btReady) Accent else Dim, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace, style = TabularNumStyle)
                        Text("Tap to tune ›", color = Dim, fontSize = 11.sp)
                    }
                }

                Column(
                    modifier = Modifier.weight(1f).cardSurface(CardShape).tactilePress { activeTray = StreamingTrayState.Usenet }.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        ProviderMonogramBadge(code = "NZB", tint = if (caps.usenetReady) BrandHover else Dim, size = 32.dp)
                        Box(modifier = Modifier.size(7.dp).clip(CircleShape).background(if (caps.usenetReady) Accent else Line))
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

            Row(
                modifier = Modifier.fillMaxWidth().cardSurface(CardShape).tactilePress { activeTray = StreamingTrayState.HomeRelay }.padding(horizontal = 14.dp, vertical = 13.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(modifier = Modifier.size(7.dp).clip(CircleShape).background(if (caps.homeRelayConfigured) Accent else Line))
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
                    model.updateExternalConfig(JSONObject().put("ranking", current.ranking.copy(maxResolution = chosen).toPatchJson()), successMessage = "Max resolution set to $chosen.")
                },
                subtle = true,
            )
            Column(modifier = Modifier.fillMaxWidth().cardSurface(CardShape).padding(horizontal = 16.dp, vertical = 4.dp)) {
                HardwareToggleLine("Prefer instant cached releases", current.ranking.preferCached, !busy) {
                    model.updateExternalConfig(JSONObject().put("ranking", current.ranking.copy(preferCached = it).toPatchJson()), null)
                }
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                HardwareToggleLine("Prefer HDR / Dolby Vision", current.ranking.preferHdr, !busy) {
                    model.updateExternalConfig(JSONObject().put("ranking", current.ranking.copy(preferHdr = it).toPatchJson()), null)
                }
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                HardwareToggleLine("Exclude CAM / TS releases", current.ranking.excludeCam, !busy) {
                    model.updateExternalConfig(JSONObject().put("ranking", current.ranking.copy(excludeCam = it).toPatchJson()), null)
                }
                if (privateRouting || current.allowExternalOverClearnet) {
                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    HardwareToggleLine("Allow external providers on Private Routing", current.allowExternalOverClearnet, !busy) {
                        model.updateExternalConfig(JSONObject().put("allowExternalOverClearnet", it), null)
                    }
                }
            }
        }
    }

    when (val tray = activeTray) {
        StreamingTrayState.PickDebrid -> ProviderPickerTray(
            eyebrow = "DEBRID RESOLVER",
            title = "Choose a Service",
            items = DebridProviderType.entries,
            code = { debridMonogram(it.id) },
            label = { it.label },
            onDismiss = { activeTray = null },
            onSelect = { activeTray = StreamingTrayState.AddDebrid(it.id) },
        )

        StreamingTrayState.PickIndexer -> ProviderPickerTray(
            eyebrow = "SIGNAL SOURCE",
            title = "Add an Indexer",
            items = IndexerProviderType.entries,
            code = { indexerMonogram(it.id) },
            label = { it.label },
            badgeHint = { if (it == IndexerProviderType.Nyaa) "1-TAP" else null },
            onDismiss = { activeTray = null },
            onSelect = { itype ->
                if (itype == IndexerProviderType.Nyaa) {
                    if (!busy) {
                        enableNyaaOneTap()
                        activeTray = null
                    }
                } else {
                    activeTray = StreamingTrayState.AddIndexer(itype.id)
                }
            },
        )

        is StreamingTrayState.AddDebrid -> {
            val selectedType = tray.type
            var keyDraft by remember(tray) { mutableStateOf("") }
            var nameDraft by remember(tray) { mutableStateOf("") }
            var baseUrlDraft by remember(tray) { mutableStateOf("") }
            val debridTestKey = "debrid:new:$selectedType"
            val formTest = testResult?.takeIf { it.first == debridTestKey }?.second
            val isTesting = testBusy && testingKey == debridTestKey

            DynamicInstrumentTray("DEBRID RESOLVER", "Patch ${DebridProviderType.labelFor(selectedType)}", onDismiss = { activeTray = null }) {
                TrayTextField(keyDraft, { keyDraft = it }, "API Key / Token", password = true)
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    CompactGlassPill("Paste key") {
                        clipboard.getText()?.text?.trim()?.takeIf { it.isNotEmpty() }?.let { keyDraft = it }
                    }
                    CompactGlassPill(
                        text = if (isTesting) "Testing…" else "Test key",
                        busy = isTesting,
                        enabled = !testBusy && keyDraft.isNotBlank(),
                    ) {
                        val cfg = JSONObject().put("type", selectedType).put("apiKey", keyDraft.trim()).apply {
                            if (baseUrlDraft.isNotBlank()) put("baseUrl", baseUrlDraft.trim())
                        }
                        runTest(debridTestKey, "debrid", cfg = cfg)
                    }
                }
                TrayTextField(nameDraft, { nameDraft = it }, "Label (optional)", placeholder = DebridProviderType.labelFor(selectedType))
                if (selectedType == DebridProviderType.Torrin.id) {
                    TrayTextField(baseUrlDraft, { baseUrlDraft = it }, "Base URL (optional)", placeholder = "https://torrin.example.com")
                }
                formTest?.let { Text(it.detail, color = if (it.ok) Accent else Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium) }
                HeroPrimaryButton(
                    text = if (busy) "Saving…" else "Save ${DebridProviderType.labelFor(selectedType)}",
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
            ProviderEditTray(
                eyebrow = DebridProviderType.labelFor(item.type),
                title = item.displayName,
                monoSubtitle = item.apiKeyPreview.ifBlank { if (item.hasApiKey) "API Key saved" else "No key" },
                rowTest = testResult?.takeIf { it.first == targetKey }?.second,
                isTesting = testBusy && testingKey == targetKey,
                testBusy = testBusy,
                busy = busy,
                testLabel = "Test Connection",
                onTest = { runTest(targetKey, "debrid", id = item.id.ifBlank { null }) },
                onRemove = {
                    val next = current.debrid.filterIndexed { i, existing ->
                        if (item.id.isNotBlank()) existing.id != item.id else i != tray.index
                    }
                    saveDebridList(next, msg = "Removed ${item.displayName}.")
                    activeTray = null
                },
                onDismiss = { activeTray = null },
            )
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

            DynamicInstrumentTray("SIGNAL INDEXER", "Patch ${typeObj.label}", onDismiss = { activeTray = null }) {
                TrayTextField(
                    urlDraft, { urlDraft = it },
                    label = if (needsUrl) "Endpoint / Manifest URL" else "URL (optional, defaults to nyaa.si)",
                    placeholder = typeObj.urlPlaceholder,
                    keyboardType = KeyboardType.Uri,
                )
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    CompactGlassPill("Paste URL") {
                        clipboard.getText()?.text?.trim()?.takeIf { it.isNotEmpty() }?.let { urlDraft = it }
                    }
                    CompactGlassPill(if (isTesting) "Testing…" else "Test URL", busy = isTesting, enabled = !testBusy && canSave) {
                        val cfg = JSONObject()
                            .put("type", typeObj.id)
                            .put("url", urlDraft.trim().ifBlank { if (!needsUrl) "https://nyaa.si" else "" })
                            .apply { if (keyDraft.isNotBlank()) put("apiKey", keyDraft.trim()) }
                        runTest(indexerTestKey, "indexer", cfg = cfg)
                    }
                }
                TrayTextField(nameDraft, { nameDraft = it }, "Name (optional)", placeholder = typeObj.label)
                if (typeObj == IndexerProviderType.Torznab || typeObj == IndexerProviderType.Newznab || typeObj == IndexerProviderType.Zilean) {
                    TrayTextField(keyDraft, { keyDraft = it }, "API Key (optional)", password = true)
                }
                formTest?.let { Text(it.detail, color = if (it.ok) Accent else Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium) }
                HeroPrimaryButton(
                    text = if (busy) "Saving…" else "Save ${typeObj.label}",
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
            ProviderEditTray(
                eyebrow = IndexerProviderType.labelFor(item.type),
                title = item.displayName,
                monoSubtitle = item.url.ifBlank { "https://nyaa.si (default)" },
                rowTest = testResult?.takeIf { it.first == targetKey }?.second,
                isTesting = testBusy && testingKey == targetKey,
                testBusy = testBusy,
                busy = busy,
                testLabel = "Test Indexer",
                onTest = { runTest(targetKey, "indexer", id = item.id.ifBlank { null }) },
                onRemove = {
                    val next = current.indexers.filterIndexed { i, existing ->
                        if (item.id.isNotBlank()) existing.id != item.id else i != tray.index
                    }
                    saveIndexerList(next, msg = "Removed ${item.displayName}.")
                    activeTray = null
                },
                onDismiss = { activeTray = null },
            )
        }

        StreamingTrayState.BitTorrent -> {
            var enabled by remember(current.torrent) { mutableStateOf(current.torrent.enabled) }
            var cacheMb by remember(current.torrent) { mutableStateOf(current.torrent.cacheMaxMb.toString()) }
            var maxConn by remember(current.torrent) { mutableStateOf(current.torrent.maxConnections.toString()) }
            var seeding by remember(current.torrent) { mutableStateOf(current.torrent.seedingEnabled) }
            var dht by remember(current.torrent) { mutableStateOf(current.torrent.dhtEnabled) }
            var engineUrl by remember(current.torrent) { mutableStateOf(current.torrent.engineUrl) }
            val btTest = testResult?.takeIf { it.first == "torrent" }?.second

            DynamicInstrumentTray("ENGINE TUNER", "Embedded BitTorrent", onDismiss = { activeTray = null }) {
                HardwareToggleLine("Enable embedded engine", enabled, !busy) { enabled = it }
                HardwareToggleLine(
                    title = if (privateRouting) "BitTorrent DHT (Paused by 2-Hop)" else "Enable BitTorrent DHT",
                    checked = if (privateRouting) false else dht,
                    enabled = !busy && !privateRouting,
                ) { dht = it }
                HardwareToggleLine("Seed cached pieces", seeding, !busy) { seeding = it }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TrayTextField(cacheMb, { cacheMb = it.filter(Char::isDigit) }, "Cache (MB)", Modifier.weight(1f), keyboardType = KeyboardType.Number)
                    TrayTextField(maxConn, { maxConn = it.filter(Char::isDigit) }, "Max Peers", Modifier.weight(1f), keyboardType = KeyboardType.Number)
                }
                TrayTextField(engineUrl, { engineUrl = it }, "External Engine URL (optional)")
                btTest?.let { Text(it.detail, color = if (it.ok) Accent else Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium) }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    HeroPrimaryButton(
                        text = if (busy) "Saving…" else "Save BitTorrent",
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
                    ) {
                        runTest("torrent", "torrent", cfg = JSONObject().put("enabled", enabled).put("engineUrl", engineUrl.trim()))
                    }
                }
            }
        }

        StreamingTrayState.Usenet -> {
            var modeTab by remember { mutableStateOf(0) }
            var host by remember { mutableStateOf("") }
            var port by remember { mutableStateOf("563") }
            var user by remember { mutableStateOf("") }
            var pass by remember { mutableStateOf("") }
            var tls by remember { mutableStateOf(true) }
            var bridgeEnabled by remember(current.usenet.bridge) { mutableStateOf(current.usenet.bridge.enabled) }
            var bridgeType by remember(current.usenet.bridge) { mutableStateOf(current.usenet.bridge.type.ifBlank { "nzbdav" }) }
            var bridgeUrl by remember(current.usenet.bridge) { mutableStateOf(current.usenet.bridge.url) }
            var bridgeKey by remember { mutableStateOf("") }

            DynamicInstrumentTray("USENET ENGINE", "NNTP & HTTP Bridge", onDismiss = { activeTray = null }) {
                GlidingSegmentedRail(listOf("NNTP (${current.usenet.servers.size})", "HTTP Bridge"), modeTab, onSelect = { modeTab = it })
                if (modeTab == 0) {
                    current.usenet.servers.forEachIndexed { idx, srv ->
                        Row(
                            modifier = Modifier.fillMaxWidth().clip(ControlShape).background(CardBg).padding(horizontal = 12.dp, vertical = 9.dp),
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
                    TrayTextField(host, { host = it }, "NNTP Host")
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TrayTextField(port, { port = it.filter(Char::isDigit) }, "Port", Modifier.weight(1f))
                        TrayTextField(user, { user = it }, "Username", Modifier.weight(1f))
                    }
                    TrayTextField(pass, { pass = it }, "Password", password = true)
                    HardwareToggleLine("Use TLS / SSL", tls, !busy) {
                        tls = it
                        if (port == "563" && !it) port = "119" else if (port == "119" && it) port = "563"
                    }
                    HeroPrimaryButton(
                        text = if (busy) "Saving…" else "Add NNTP Server",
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
                        USENET_BRIDGE_TYPES.map { it.uppercase(Locale.ROOT) },
                        USENET_BRIDGE_TYPES.indexOf(bridgeType).coerceAtLeast(0),
                        onSelect = { bridgeType = USENET_BRIDGE_TYPES[it] },
                    )
                    TrayTextField(bridgeUrl, { bridgeUrl = it }, "Bridge URL")
                    TrayTextField(
                        bridgeKey, { bridgeKey = it }, "Bridge API Key",
                        placeholder = if (current.usenet.bridge.hasApiKey) "Saved on this device" else "Enter API key",
                        password = true,
                    )
                    HeroPrimaryButton(
                        text = if (busy) "Saving…" else "Save Bridge",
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
            var enabled by remember(current.homeRelay) { mutableStateOf(current.homeRelay.enabled) }
            var url by remember(current.homeRelay) { mutableStateOf(current.homeRelay.url) }
            var token by remember { mutableStateOf("") }
            val hrTest = testResult?.takeIf { it.first == "homeRelay" }?.second

            DynamicInstrumentTray("REMOTE DOWNLOADS", "Home Relay Handoff", onDismiss = { activeTray = null }) {
                HardwareToggleLine("Delegate saves to Home Relay", enabled, !busy) { enabled = it }
                TrayTextField(
                    url, { url = it }, "Home Relay URL",
                    placeholder = "http://192.168.1.20:8174",
                    supportingText = "With a URL set, this device also connects directly to that relay when both are at home.",
                )
                TrayTextField(
                    token, { token = it }, "Owner API Token (optional)",
                    placeholder = if (current.homeRelay.hasApiToken) "Saved on this device" else "Leave blank if local",
                    password = true,
                )
                hrTest?.let { Text(it.detail, color = if (it.ok) Accent else Danger, fontSize = 12.sp, fontWeight = FontWeight.Medium) }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    HeroPrimaryButton(
                        text = if (busy) "Saving…" else "Save Home Relay",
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
                    ) {
                        val cfg = JSONObject().put("url", url.trim()).apply { if (token.isNotBlank()) put("apiToken", token.trim()) }
                        runTest("homeRelay", "homeRelay", cfg = cfg)
                    }
                }
            }
        }

        null -> Unit
    }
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
        modifier = Modifier.fillMaxWidth().clickable(enabled = enabled) { onToggle(!checked) }.padding(vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = if (enabled) Ink else Dim, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            if (!subtitle.isNullOrBlank()) Text(subtitle, color = Dim, fontSize = 12.sp, lineHeight = 16.sp)
        }
        HardwareSwitch(checked = checked, enabled = enabled, onCheckedChange = onToggle)
    }
}

@Composable
private fun CompactGlassPill(
    text: String,
    icon: ImageVector? = null,
    busy: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier.clip(PillShape).background(CardBg).tactilePress(enabled = enabled, onClick = onClick).padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (busy) CircularProgressIndicator(color = Ink, strokeWidth = 1.75.dp, modifier = Modifier.size(13.dp))
        else if (icon != null) Icon(icon, null, tint = if (enabled) Ink else Dim, modifier = Modifier.size(14.dp))
        Text(text, color = if (enabled) Ink else Dim, fontSize = 12.sp, fontWeight = FontWeight.Medium, maxLines = 1)
    }
}

@Composable
private fun CompactAddHeaderPill(label: String, onClick: () -> Unit) {
    Box(
        modifier = Modifier.clip(PillShape).background(CardElevated).tactilePress(onClick = onClick).padding(horizontal = 10.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, color = Ink, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}

@Composable
private fun CompactDangerPill(text: String, enabled: Boolean = true, onClick: () -> Unit) {
    Box(
        modifier = Modifier.clip(PillShape).background(Danger.copy(alpha = 0.14f)).tactilePress(enabled = enabled, onClick = onClick).padding(horizontal = 14.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, color = Danger, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}
