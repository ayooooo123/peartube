package com.peartube.app.ui

import androidx.compose.animation.AnimatedVisibility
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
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
import com.peartube.app.AppModel
import com.peartube.app.DebridProviderType
import com.peartube.app.EXTERNAL_MAX_RESOLUTIONS
import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalDebridConfig
import com.peartube.app.ExternalGlobalHit
import com.peartube.app.ExternalIndexerConfig
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.ExternalTorrentConfig
import com.peartube.app.ExternalUsenetServerConfig
import com.peartube.app.IndexerProviderType
import com.peartube.app.Screen
import com.peartube.shared.formatBytes
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

private val USENET_BRIDGE_TYPES = listOf("nzbdav", "altmount", "sabnzbd")

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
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
    var showRejected by remember(target) { mutableStateOf(false) }

    ModalBottomSheet(
        onDismissRequest = { model.closeSourcesPicker() },
        containerColor = CardBg,
        scrimColor = Bg.copy(alpha = 0.78f),
        dragHandle = null,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        modifier = Modifier.statusBarsPadding(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 16.dp),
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
                        text = "Sources",
                        color = Dim,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        letterSpacing = 0.8.sp,
                    )
                    Text(
                        text = target.displayTitle,
                        color = Ink,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(GlassBg)
                        .border(0.75.dp, GlassBorder, CircleShape)
                        .semantics { contentDescription = "Refresh sources" }
                        .clickable(enabled = !searchState.busy) { model.refreshSourcesPicker() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(ReplayIcon, null, tint = Ink, modifier = Modifier.size(17.dp))
                }
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(GlassBg)
                        .border(0.75.dp, GlassBorder, CircleShape)
                        .semantics { contentDescription = "Close sources" }
                        .clickable { model.closeSourcesPicker() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(CloseIcon, null, tint = Ink, modifier = Modifier.size(17.dp))
                }
            }

            // Loading bar
            if (searchState.busy) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(CardShape)
                        .background(CardElevated)
                        .border(0.75.dp, GlassBorder, CardShape)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    CircularProgressIndicator(
                        color = Brand,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = "Checking PearTube P2P & external indexers…",
                        color = Ink,
                        fontSize = 13.5.sp,
                    )
                }
            }

            // Error banner
            searchState.error?.takeIf { it.isNotBlank() }?.let { err ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(CardShape)
                        .background(Danger.copy(alpha = 0.14f))
                        .border(0.75.dp, Danger.copy(alpha = 0.45f), CardShape)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(text = err, color = Danger, fontSize = 13.sp)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        CompactGlassPill(
                            text = "Provider Settings",
                            onClick = {
                                model.closeSourcesPicker()
                                model.pushScreen(Screen.Settings)
                            },
                        )
                    }
                }
            }

            if (result != null) {
                // PearTube Library & P2P Network hits first
                val hasPearTube = !result.peartube.isEmpty
                if (hasPearTube) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = "PearTube P2P",
                            color = Accent,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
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

                // Playable external & P2P magnet releases
                if (playableCandidates.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = "Streams & Magnets (${playableCandidates.size})",
                                    color = Ink,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                val countParts = buildList {
                                    if (result.counts.p2pMagnets > 0) add("${result.counts.p2pMagnets} P2P magnet${if (result.counts.p2pMagnets == 1) "" else "s"}")
                                    if (result.counts.externalIndexers > 0) add("${result.counts.externalIndexers} indexer${if (result.counts.externalIndexers == 1) "" else "s"}")
                                }
                                if (countParts.isNotEmpty()) {
                                    Text(
                                        text = countParts.joinToString(" · "),
                                        color = Dim,
                                        fontSize = 11.5.sp,
                                    )
                                }
                            }
                            if (result.homeRelayConfigured) {
                                SourceBadgePill(
                                    text = "Home Relay Ready",
                                    containerColor = Brand.copy(alpha = 0.18f),
                                    contentColor = BrandRing,
                                    borderColor = Brand.copy(alpha = 0.45f),
                                )
                            }
                        }
                        playableCandidates.forEach { candidate ->
                            val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) &&
                                !candidate.cached &&
                                debridCount == 0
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
                                    model.saveExternalCandidate(
                                        candidate = candidate,
                                        target = if (canSaveRelay) "relay" else "local",
                                    )
                                },
                                onSaveLocal = if (canSaveRelay) {
                                    { model.saveExternalCandidate(candidate = candidate, target = "local") }
                                } else {
                                    null
                                },
                            )
                        }
                    }
                }

                // Empty state when neither PearTube nor external indexers returned releases
                if (!searchState.busy && !hasPearTube && playableCandidates.isEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(CardShape)
                            .background(CardElevated)
                            .border(0.75.dp, GlassBorder, CardShape)
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "No playable sources found",
                            color = Ink,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = "Embedded BitTorrent and PearTube's P2P magnet index work out of the box. Configure a Debrid provider or Stremio, Torznab, Newznab, Zilean, or Nyaa indexer in Settings for additional releases.",
                            color = Dim,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                        )
                        HeroPrimaryButton(
                            text = "Configure Streaming Providers",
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

                // Filtered / rejected releases (collapsed by default)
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
                                text = "Filtered releases (${rejectedCandidates.size})",
                                color = Dim,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.weight(1f),
                            )
                            Icon(
                                imageVector = if (showRejected) ChevronDownIcon else ChevronRightIcon,
                                contentDescription = null,
                                tint = Dim,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                        AnimatedVisibility(showRejected) {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                rejectedCandidates.forEach { candidate ->
                                    val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) &&
                                        !candidate.cached &&
                                        debridCount == 0
                                    val canSaveRelay = result.homeRelayConfigured && !localTorrentOnly
                                    ExternalCandidateRow(
                                        candidate = candidate,
                                        homeRelayConfigured = canSaveRelay,
                                        resolving = searchState.resolvingCandidateId == candidate.id,
                                        saving = searchState.savingCandidateId == candidate.id,
                                        anyBusy = searchState.resolvingCandidateId != null || searchState.savingCandidateId != null,
                                        onPlay = { model.playExternalCandidate(candidate) },
                                        onSaveDefault = {
                                            model.saveExternalCandidate(
                                                candidate = candidate,
                                                target = if (canSaveRelay) "relay" else "local",
                                            )
                                        },
                                        onSaveLocal = null,
                                    )
                                }
                            }
                        }
                    }
                }

                // Indexer errors & warnings
                val errorMessages = result.errors.mapNotNull { err ->
                    listOfNotNull(
                        err.indexer.takeIf { it.isNotBlank() },
                        err.message.takeIf { it.isNotBlank() },
                    ).joinToString(": ").takeIf { it.isNotBlank() }
                }
                val noticeLines = (errorMessages + result.warnings).distinct()
                if (noticeLines.isNotEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(CardElevated)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = "Indexer notices",
                            color = Warn,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        noticeLines.forEach { label ->
                            Text(text = label, color = Dim, fontSize = 12.sp)
                        }
                    }
                }
            }

            Spacer(Modifier.height(8.dp))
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
            .clip(CardShape)
            .background(CardElevated)
            .border(0.75.dp, Accent.copy(alpha = 0.40f), CardShape)
            .padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(
                text = entry.title,
                color = Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SourceBadgePill(
                    text = if (entry.local) "On Device" else "PearTube Channel",
                    containerColor = Accent.copy(alpha = 0.16f),
                    contentColor = Accent,
                    borderColor = Accent.copy(alpha = 0.45f),
                )
                if (entry.size > 0L) {
                    Text(text = formatBytes(entry.size), color = Dim, fontSize = 11.5.sp)
                }
            }
        }
        CompactPearlPill(
            text = "Play",
            icon = PlayIcon,
            onClick = onPlay,
        )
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
            .clip(CardShape)
            .background(CardElevated)
            .border(0.75.dp, Brand.copy(alpha = 0.35f), CardShape)
            .padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(
                text = hit.title.ifBlank { hit.id.ifBlank { "PearTube Relay Stream" } },
                color = Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SourceBadgePill(
                    text = "PearTube P2P",
                    containerColor = Brand.copy(alpha = 0.18f),
                    contentColor = BrandRing,
                    borderColor = Brand.copy(alpha = 0.45f),
                )
                if (hit.relays > 0) {
                    Text(
                        text = "${hit.relays} relay${if (hit.relays == 1) "" else "s"}",
                        color = Dim,
                        fontSize = 11.5.sp,
                    )
                }
                if (hit.size > 0L) {
                    Text(text = formatBytes(hit.size), color = Dim, fontSize = 11.5.sp)
                }
            }
        }
        CompactPearlPill(
            text = "Play",
            icon = PlayIcon,
            enabled = hit.magnetUrl.isNotBlank(),
            onClick = onPlay,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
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
) {
    val borderColor = when {
        candidate.rejected -> Line
        candidate.cached -> Accent.copy(alpha = 0.45f)
        candidate.isP2pMagnet -> Brand.copy(alpha = 0.40f)
        else -> GlassBorder
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardElevated)
            .border(0.75.dp, borderColor, CardShape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = candidate.displayTitle,
            color = if (candidate.rejected) Dim else Ink,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )

        if (candidate.rejected && candidate.rejectedReason.isNotBlank()) {
            Text(
                text = "Filtered: ${candidate.rejectedReason}",
                color = Warn,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.Medium,
            )
        }

        // Release badges: PearTube P2P, Cached, Direct/Usenet, quality/badges, fileIdx, size, seeders, relays, indexer
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (candidate.isP2pMagnet) {
                SourceBadgePill(
                    text = "PearTube P2P",
                    containerColor = Brand.copy(alpha = 0.18f),
                    contentColor = BrandRing,
                    borderColor = Brand.copy(alpha = 0.45f),
                )
            }
            if (candidate.cached) {
                val cachedList = candidate.cachedProviders.ifEmpty { candidate.cachedBy }
                val cachedLabel = if (cachedList.isNotEmpty()) {
                    "Cached · ${cachedList.first()}"
                } else {
                    "Cached"
                }
                SourceBadgePill(
                    text = cachedLabel,
                    containerColor = Accent.copy(alpha = 0.16f),
                    contentColor = Accent,
                    borderColor = Accent.copy(alpha = 0.45f),
                )
            } else if (candidate.kind == "direct") {
                SourceBadgePill(
                    text = "Direct",
                    containerColor = Accent.copy(alpha = 0.14f),
                    contentColor = Accent,
                    borderColor = Accent.copy(alpha = 0.35f),
                )
            } else if (candidate.kind == "nzb") {
                SourceBadgePill(
                    text = "Usenet",
                    containerColor = Brand.copy(alpha = 0.18f),
                    contentColor = BrandRing,
                    borderColor = Brand.copy(alpha = 0.40f),
                )
            }

            candidate.badges.forEach { badge ->
                val isHdr = badge.equals("DV", ignoreCase = true) ||
                    badge.startsWith("HDR", ignoreCase = true) ||
                    badge.equals("HLG", ignoreCase = true)
                val is4k = badge.equals("2160p", ignoreCase = true)
                SourceBadgePill(
                    text = badge,
                    containerColor = when {
                        isHdr -> Warn.copy(alpha = 0.16f)
                        is4k -> Brand.copy(alpha = 0.18f)
                        else -> GlassBg
                    },
                    contentColor = when {
                        isHdr -> Warn
                        is4k -> BrandRing
                        else -> Ink
                    },
                    borderColor = when {
                        isHdr -> Warn.copy(alpha = 0.40f)
                        is4k -> Brand.copy(alpha = 0.45f)
                        else -> GlassBorder
                    },
                )
            }

            val qLabel = candidate.quality.ifBlank { candidate.resolution }
            if (qLabel.isNotBlank() && candidate.badges.none { it.equals(qLabel, ignoreCase = true) }) {
                SourceBadgePill(
                    text = qLabel,
                    containerColor = GlassBg,
                    contentColor = Ink,
                    borderColor = GlassBorder,
                )
            }

            candidate.fileIdx?.let { idx ->
                SourceBadgePill(
                    text = "File #$idx",
                    containerColor = CardBg,
                    contentColor = Dim,
                    borderColor = Line,
                )
            }
            if (candidate.sizeBytes > 0L) {
                SourceBadgePill(
                    text = formatBytes(candidate.sizeBytes),
                    containerColor = CardBg,
                    contentColor = Dim,
                    borderColor = Line,
                )
            }
            if (candidate.seeders > 0) {
                SourceBadgePill(
                    text = "▲ ${candidate.seeders}",
                    containerColor = CardBg,
                    contentColor = Dim,
                    borderColor = Line,
                )
            }
            if (candidate.relays > 0) {
                SourceBadgePill(
                    text = "${candidate.relays} relay${if (candidate.relays == 1) "" else "s"}",
                    containerColor = Brand.copy(alpha = 0.14f),
                    contentColor = BrandRing,
                    borderColor = Brand.copy(alpha = 0.35f),
                )
            }
            val displayIndexers = if (candidate.isP2pMagnet) {
                candidate.indexers.filterNot { it.equals("PearTube P2P", ignoreCase = true) }
            } else {
                candidate.indexers
            }
            if (displayIndexers.isNotEmpty()) {
                SourceBadgePill(
                    text = displayIndexers.joinToString(" · "),
                    containerColor = CardBg,
                    contentColor = Dim,
                    borderColor = Line,
                )
            }
        }

        // Play & Save actions
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            CompactPearlPill(
                text = if (resolving) "Resolving…" else "Play",
                icon = if (resolving) null else PlayIcon,
                busy = resolving,
                enabled = !anyBusy,
                onClick = onPlay,
            )
            if (onCast != null) {
                CompactGlassPill(
                    text = "Cast",
                    icon = CastIcon,
                    enabled = !anyBusy,
                    onClick = onCast,
                )
            }
            CompactGlassPill(
                text = when {
                    saving -> "Saving…"
                    homeRelayConfigured -> "Save to Relay"
                    else -> "Save to PearTube"
                },
                icon = if (saving) null else DownloadIcon,
                busy = saving,
                enabled = !anyBusy,
                onClick = onSaveDefault,
            )
            if (onSaveLocal != null) {
                CompactGlassPill(
                    text = "Save Local",
                    enabled = !anyBusy,
                    onClick = onSaveLocal,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ExternalStreamingSettingsSection(
    model: AppModel,
) {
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

    // Add Debrid form state
    var showAddDebrid by rememberSaveable { mutableStateOf(false) }
    var newDebridType by rememberSaveable { mutableStateOf(DebridProviderType.RealDebrid.id) }
    var newDebridName by rememberSaveable { mutableStateOf("") }
    var newDebridKey by rememberSaveable { mutableStateOf("") }
    var newDebridBaseUrl by rememberSaveable { mutableStateOf("") }

    // Add Indexer form state
    var showAddIndexer by rememberSaveable { mutableStateOf(false) }
    var newIndexerType by rememberSaveable { mutableStateOf(IndexerProviderType.Stremio.id) }
    var newIndexerName by rememberSaveable { mutableStateOf("") }
    var newIndexerUrl by rememberSaveable { mutableStateOf("") }
    var newIndexerKey by rememberSaveable { mutableStateOf("") }

    // Usenet collapsible section state
    var showUsenet by rememberSaveable { mutableStateOf(false) }
    var showAddNntp by rememberSaveable { mutableStateOf(false) }
    var nntpName by rememberSaveable { mutableStateOf("") }
    var nntpHost by rememberSaveable { mutableStateOf("") }
    var nntpPort by rememberSaveable { mutableStateOf("563") }
    var nntpTls by rememberSaveable { mutableStateOf(true) }
    var nntpUser by rememberSaveable { mutableStateOf("") }
    var nntpPass by rememberSaveable { mutableStateOf("") }
    var nntpConnections by rememberSaveable { mutableStateOf("4") }

    var bridgeEnabled by rememberSaveable { mutableStateOf(current.usenet.bridge.enabled) }
    var bridgeType by rememberSaveable { mutableStateOf(current.usenet.bridge.type) }
    var bridgeUrl by rememberSaveable { mutableStateOf(current.usenet.bridge.url) }
    var bridgeKey by rememberSaveable { mutableStateOf("") }
    var bridgeInitialized by remember { mutableStateOf(false) }

    // Embedded BitTorrent engine state
    var showTorrent by rememberSaveable { mutableStateOf(false) }
    var torrentEnabled by rememberSaveable { mutableStateOf(current.torrent.enabled) }
    var torrentEngineUrl by rememberSaveable { mutableStateOf(current.torrent.engineUrl) }
    var torrentCacheMaxMb by rememberSaveable { mutableStateOf(current.torrent.cacheMaxMb.toString()) }
    var torrentMaxConnections by rememberSaveable { mutableStateOf(current.torrent.maxConnections.toString()) }
    var torrentSeedingEnabled by rememberSaveable { mutableStateOf(current.torrent.seedingEnabled) }
    var torrentMaxUploadKbps by rememberSaveable { mutableStateOf(current.torrent.maxUploadKbps.toString()) }
    var torrentSeedRatioLimit by rememberSaveable { mutableStateOf(current.torrent.seedRatioLimit.toString()) }
    var torrentDhtEnabled by rememberSaveable { mutableStateOf(current.torrent.dhtEnabled) }
    var torrentInitialized by remember { mutableStateOf(false) }

    // Home Relay handoff state
    var showHomeRelay by rememberSaveable { mutableStateOf(false) }
    var homeRelayEnabled by rememberSaveable { mutableStateOf(current.homeRelay.enabled) }
    var homeRelayUrl by rememberSaveable { mutableStateOf(current.homeRelay.url) }
    var homeRelayToken by rememberSaveable { mutableStateOf("") }
    var homeRelayInitialized by remember { mutableStateOf(false) }

    LaunchedEffect(config) {
        val loaded = config ?: return@LaunchedEffect
        if (!bridgeInitialized) {
            bridgeEnabled = loaded.usenet.bridge.enabled
            bridgeType = loaded.usenet.bridge.type.ifBlank { "nzbdav" }
            bridgeUrl = loaded.usenet.bridge.url
            bridgeInitialized = true
        }
        if (!torrentInitialized) {
            torrentEnabled = loaded.torrent.enabled
            torrentEngineUrl = loaded.torrent.engineUrl
            torrentCacheMaxMb = loaded.torrent.cacheMaxMb.toString()
            torrentMaxConnections = loaded.torrent.maxConnections.toString()
            torrentSeedingEnabled = loaded.torrent.seedingEnabled
            torrentMaxUploadKbps = loaded.torrent.maxUploadKbps.toString()
            torrentSeedRatioLimit = loaded.torrent.seedRatioLimit.toString()
            torrentDhtEnabled = loaded.torrent.dhtEnabled
            torrentInitialized = true
        }
        if (!homeRelayInitialized) {
            homeRelayEnabled = loaded.homeRelay.enabled
            homeRelayUrl = loaded.homeRelay.url
            homeRelayInitialized = true
        }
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
        modifier = Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardBg)
            .border(0.75.dp, GlassBorder, CardShape)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Card Header + Readiness Pill
        val torrentReady = caps.torrentAvailable || caps.torrent.available
        val pillLabel = when {
            caps.ready || torrentReady || caps.p2pMagnetIndex -> {
                val parts = buildList {
                    if (caps.debridCount > 0) add("${caps.debridCount} debrid")
                    if (caps.indexerCount > 0) add("${caps.indexerCount} indexer${if (caps.indexerCount == 1) "" else "s"}")
                    if (caps.usenetReady) add("Usenet")
                    if (torrentReady) add("BitTorrent")
                    if (caps.p2pMagnetIndex) add("P2P Index")
                }
                if (parts.isEmpty()) "Ready" else parts.joinToString(" · ")
            }
            config == null && busy -> "Loading…"
            else -> "Not configured"
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "Streaming providers & indexers",
                color = Ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            SourceBadgePill(
                text = pillLabel,
                containerColor = if (caps.ready || torrentReady) Accent.copy(alpha = 0.14f) else GlassBg,
                contentColor = if (caps.ready || torrentReady) Accent else Dim,
                borderColor = if (caps.ready || torrentReady) Accent.copy(alpha = 0.45f) else GlassBorder,
            )
        }

        Text(
            text = "PearTube checks your library and P2P network first, then streams via embedded BitTorrent, P2P magnets, or your configured debrid and Usenet providers.",
            color = Dim,
            fontSize = 12.5.sp,
            lineHeight = 17.sp,
        )

        val effectiveShareMagnetIndex = if (privateRouting) false else current.shareMagnetIndex
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(ControlShape)
                .background(CardElevated)
                .border(0.5.dp, GlassBorder, ControlShape)
                .toggleable(
                    value = effectiveShareMagnetIndex,
                    enabled = !busy && !privateRouting,
                    role = Role.Switch,
                    onValueChange = { next ->
                        model.updateExternalConfig(
                            JSONObject().put("shareMagnetIndex", next),
                            successMessage = if (next) "P2P magnet indexing enabled." else "P2P magnet indexing paused.",
                        )
                    },
                )
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = "Share P2P magnet index",
                    color = Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                )
                Text(
                    text = if (privateRouting) {
                        "Disabled while Private DHT routing is active. Public P2P magnet publishing is off."
                    } else {
                        "Publish discovered magnet metadata across PearTube's P2P search network so peers can find streams."
                    },
                    color = Dim,
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                )
            }
            Switch(
                checked = effectiveShareMagnetIndex,
                onCheckedChange = null,
                enabled = !busy && !privateRouting,
                colors = SwitchDefaults.colors(checkedTrackColor = Brand),
            )
        }

        configError?.let { Text(text = it, color = Danger, fontSize = 12.5.sp) }
        configMessage?.let { Text(text = it, color = Accent, fontSize = 12.5.sp) }
        testResult?.let { (_, res) ->
            Text(
                text = res.detail,
                color = if (res.ok) Accent else Danger,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
            )
        }

        HorizontalDivider(color = Line.copy(alpha = 0.55f))

        // --- 1. DEBRID PROVIDERS ---
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "Debrid providers",
                color = Ink,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            CompactGlassPill(
                text = if (showAddDebrid) "Cancel" else "Add",
                icon = if (showAddDebrid) null else AddIcon,
                onClick = { showAddDebrid = !showAddDebrid },
            )
        }

        if (current.debrid.isEmpty()) {
            Text(
                text = "No debrid providers configured (Real-Debrid, TorBox, AllDebrid, Premiumize, Debrid-Link, Torrin).",
                color = Dim,
                fontSize = 12.5.sp,
            )
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                current.debrid.forEach { provider ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(CardElevated)
                            .border(0.5.dp, GlassBorder, ControlShape)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = provider.displayName,
                                color = Ink,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val sub = listOfNotNull(
                                DebridProviderType.labelFor(provider.type),
                                provider.apiKeyPreview.takeIf { it.isNotBlank() } ?: if (provider.hasApiKey) "Key saved" else "No key",
                            ).joinToString(" · ")
                            Text(
                                text = sub,
                                color = Dim,
                                fontSize = 11.5.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        CompactGlassPill(
                            text = "Test",
                            enabled = !testBusy && !busy,
                            onClick = {
                                model.testExternalTarget(
                                    targetKey = "debrid:${provider.id}",
                                    kind = "debrid",
                                    id = provider.id,
                                )
                            },
                        )
                        CompactDangerPill(
                            text = "Remove",
                            enabled = !busy,
                            onClick = {
                                val next = current.debrid.filterNot { it.id == provider.id }
                                saveDebridList(next, msg = "Removed ${provider.displayName}.")
                            },
                        )
                    }
                }
            }
        }

        AnimatedVisibility(showAddDebrid) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(ControlShape)
                    .background(CardElevated)
                    .border(0.75.dp, GlassBorder, ControlShape)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("Select provider", color = Dim, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    DebridProviderType.entries.forEach { pt ->
                        SelectableChipPill(
                            label = pt.label,
                            selected = newDebridType == pt.id,
                            onClick = { newDebridType = pt.id },
                        )
                    }
                }
                OutlinedTextField(
                    value = newDebridKey,
                    onValueChange = { newDebridKey = it },
                    singleLine = true,
                    label = { Text("API Key / Token") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Password,
                    ),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = newDebridName,
                    onValueChange = { newDebridName = it },
                    singleLine = true,
                    label = { Text("Label (optional)") },
                    placeholder = { Text(DebridProviderType.labelFor(newDebridType)) },
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (newDebridType == DebridProviderType.Torrin.id) {
                    OutlinedTextField(
                        value = newDebridBaseUrl,
                        onValueChange = { newDebridBaseUrl = it },
                        singleLine = true,
                        label = { Text("Base URL (optional)") },
                        placeholder = { Text("https://torrin.example.com") },
                        keyboardOptions = KeyboardOptions(
                            capitalization = KeyboardCapitalization.None,
                            autoCorrectEnabled = false,
                            keyboardType = KeyboardType.Uri,
                        ),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    HeroPrimaryButton(
                        text = if (busy) "Saving…" else "Save Provider",
                        enabled = !busy && newDebridKey.isNotBlank(),
                        shape = PillShape,
                        onClick = {
                            val nextItem = ExternalDebridConfig(
                                type = newDebridType,
                                name = newDebridName.trim().ifBlank { DebridProviderType.labelFor(newDebridType) },
                                enabled = true,
                                priority = current.debrid.size,
                                baseUrl = newDebridBaseUrl.trim(),
                            )
                            val updated = current.debrid + nextItem
                            saveDebridList(
                                updated = updated,
                                addedNewKey = updated.lastIndex to newDebridKey.trim(),
                                msg = "Added ${nextItem.displayName}.",
                            )
                            newDebridKey = ""
                            newDebridName = ""
                            newDebridBaseUrl = ""
                            showAddDebrid = false
                        },
                        modifier = Modifier.weight(1f),
                    )
                    CompactGlassPill(
                        text = "Test",
                        enabled = !testBusy && newDebridKey.isNotBlank(),
                        onClick = {
                            val cfg = JSONObject()
                                .put("type", newDebridType)
                                .put("apiKey", newDebridKey.trim())
                                .apply {
                                    if (newDebridBaseUrl.isNotBlank()) put("baseUrl", newDebridBaseUrl.trim())
                                }
                            model.testExternalTarget(targetKey = "debrid:new", kind = "debrid", config = cfg)
                        },
                    )
                }
            }
        }

        HorizontalDivider(color = Line.copy(alpha = 0.55f))

        // --- 2. INDEXERS & SCRAPERS ---
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "Indexers & scrapers",
                color = Ink,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            CompactGlassPill(
                text = if (showAddIndexer) "Cancel" else "Add",
                icon = if (showAddIndexer) null else AddIcon,
                onClick = { showAddIndexer = !showAddIndexer },
            )
        }

        if (current.indexers.isEmpty()) {
            Text(
                text = "No indexers configured (Stremio addons, Torznab, Newznab, Zilean, Nyaa).",
                color = Dim,
                fontSize = 12.5.sp,
            )
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                current.indexers.forEach { indexer ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(CardElevated)
                            .border(0.5.dp, GlassBorder, ControlShape)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = indexer.displayName,
                                color = Ink,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = "${IndexerProviderType.labelFor(indexer.type)} · ${indexer.url}",
                                color = Dim,
                                fontSize = 11.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        CompactGlassPill(
                            text = "Test",
                            enabled = !testBusy && !busy,
                            onClick = {
                                model.testExternalTarget(
                                    targetKey = "indexer:${indexer.id}",
                                    kind = "indexer",
                                    id = indexer.id,
                                )
                            },
                        )
                        CompactDangerPill(
                            text = "Remove",
                            enabled = !busy,
                            onClick = {
                                val next = current.indexers.filterNot { it.id == indexer.id }
                                saveIndexerList(next, msg = "Removed ${indexer.displayName}.")
                            },
                        )
                    }
                }
            }
        }

        AnimatedVisibility(showAddIndexer) {
            val selectedTypeObj = IndexerProviderType.fromId(newIndexerType) ?: IndexerProviderType.Stremio
            val needsUrl = selectedTypeObj != IndexerProviderType.Nyaa
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(ControlShape)
                    .background(CardElevated)
                    .border(0.75.dp, GlassBorder, ControlShape)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("Select indexer type", color = Dim, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    IndexerProviderType.entries.forEach { itype ->
                        SelectableChipPill(
                            label = itype.label,
                            selected = newIndexerType == itype.id,
                            onClick = { newIndexerType = itype.id },
                        )
                    }
                }
                OutlinedTextField(
                    value = newIndexerName,
                    onValueChange = { newIndexerName = it },
                    singleLine = true,
                    label = { Text("Name") },
                    placeholder = { Text(selectedTypeObj.label) },
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = newIndexerUrl,
                    onValueChange = { newIndexerUrl = it },
                    singleLine = true,
                    label = { Text(if (needsUrl) "Endpoint URL" else "URL (optional, defaults to nyaa.si)") },
                    placeholder = { Text(selectedTypeObj.urlPlaceholder) },
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Uri,
                    ),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (selectedTypeObj == IndexerProviderType.Torznab ||
                    selectedTypeObj == IndexerProviderType.Newznab ||
                    selectedTypeObj == IndexerProviderType.Zilean
                ) {
                    OutlinedTextField(
                        value = newIndexerKey,
                        onValueChange = { newIndexerKey = it },
                        singleLine = true,
                        label = { Text("API Key (optional)") },
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(
                            capitalization = KeyboardCapitalization.None,
                            autoCorrectEnabled = false,
                            keyboardType = KeyboardType.Password,
                        ),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                val canSaveIndexer = !needsUrl || newIndexerUrl.isNotBlank()
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    HeroPrimaryButton(
                        text = if (busy) "Saving…" else "Save Indexer",
                        enabled = !busy && canSaveIndexer,
                        shape = PillShape,
                        onClick = {
                            val nextItem = ExternalIndexerConfig(
                                type = newIndexerType,
                                name = newIndexerName.trim().ifBlank { selectedTypeObj.label },
                                enabled = true,
                                priority = current.indexers.size,
                                url = newIndexerUrl.trim(),
                            )
                            val updated = current.indexers + nextItem
                            saveIndexerList(
                                updated = updated,
                                addedNewKey = newIndexerKey.trim().takeIf { it.isNotEmpty() }?.let { updated.lastIndex to it },
                                msg = "Added ${nextItem.displayName}.",
                            )
                            newIndexerName = ""
                            newIndexerUrl = ""
                            newIndexerKey = ""
                            showAddIndexer = false
                        },
                        modifier = Modifier.weight(1f),
                    )
                    CompactGlassPill(
                        text = "Test",
                        enabled = !testBusy && canSaveIndexer,
                        onClick = {
                            val cfg = JSONObject()
                                .put("type", newIndexerType)
                                .put("url", newIndexerUrl.trim().ifBlank { if (selectedTypeObj == IndexerProviderType.Nyaa) "https://nyaa.si" else "" })
                                .apply {
                                    if (newIndexerKey.isNotBlank()) put("apiKey", newIndexerKey.trim())
                                }
                            model.testExternalTarget(targetKey = "indexer:new", kind = "indexer", config = cfg)
                        },
                    )
                }
            }
        }

        HorizontalDivider(color = Line.copy(alpha = 0.55f))

        // --- 3. USENET (NNTP & HTTP BRIDGE) ---
        CollapsibleSubsectionHeader(
            title = "Usenet (NNTP & Bridge)",
            summary = when {
                current.usenet.servers.isNotEmpty() && current.usenet.bridge.enabled -> "${current.usenet.servers.size} NNTP + Bridge"
                current.usenet.servers.isNotEmpty() -> "${current.usenet.servers.size} NNTP server${if (current.usenet.servers.size == 1) "" else "s"}"
                current.usenet.bridge.enabled -> current.usenet.bridge.type.uppercase(Locale.ROOT)
                else -> "Off"
            },
            expanded = showUsenet,
            onToggle = { showUsenet = !showUsenet },
        )
        AnimatedVisibility(showUsenet) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("NNTP Servers", color = Dim, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    CompactGlassPill(
                        text = if (showAddNntp) "Cancel" else "Add Server",
                        onClick = { showAddNntp = !showAddNntp },
                    )
                }
                current.usenet.servers.forEach { srv ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(CardElevated)
                            .border(0.5.dp, GlassBorder, ControlShape)
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(srv.displayName, color = Ink, fontSize = 13.5.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                text = "${srv.host}:${srv.port} · ${if (srv.tls) "TLS" else "Plain"} · ${srv.connections} conn",
                                color = Dim,
                                fontSize = 11.5.sp,
                            )
                        }
                        CompactGlassPill(
                            text = "Test",
                            enabled = !testBusy && !busy,
                            onClick = { model.testExternalTarget("usenet:${srv.id}", "usenet", id = srv.id) },
                        )
                        CompactDangerPill(
                            text = "Remove",
                            enabled = !busy,
                            onClick = {
                                val next = current.usenet.servers.filterNot { it.id == srv.id }
                                saveUsenetServers(next, msg = "Removed ${srv.displayName}.")
                            },
                        )
                    }
                }
                AnimatedVisibility(showAddNntp) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(CardElevated)
                            .border(0.75.dp, GlassBorder, ControlShape)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedTextField(
                            value = nntpHost,
                            onValueChange = { nntpHost = it },
                            singleLine = true,
                            label = { Text("NNTP Host") },
                            placeholder = { Text("news.provider.com") },
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                            shape = CardShape,
                            colors = fieldColors(),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(
                                value = nntpPort,
                                onValueChange = { nntpPort = it.filter(Char::isDigit) },
                                singleLine = true,
                                label = { Text("Port") },
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                                shape = CardShape,
                                colors = fieldColors(),
                                modifier = Modifier.weight(1f),
                            )
                            OutlinedTextField(
                                value = nntpConnections,
                                onValueChange = { nntpConnections = it.filter(Char::isDigit) },
                                singleLine = true,
                                label = { Text("Connections") },
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                                shape = CardShape,
                                colors = fieldColors(),
                                modifier = Modifier.weight(1f),
                            )
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .toggleable(value = nntpTls, role = Role.Switch, onValueChange = {
                                    nntpTls = it
                                    if (nntpPort == "563" && !it) nntpPort = "119"
                                    else if (nntpPort == "119" && it) nntpPort = "563"
                                }),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("Use TLS / SSL", color = Ink, fontSize = 13.5.sp, modifier = Modifier.weight(1f))
                            Switch(checked = nntpTls, onCheckedChange = null, colors = SwitchDefaults.colors(checkedTrackColor = Brand))
                        }
                        OutlinedTextField(
                            value = nntpUser,
                            onValueChange = { nntpUser = it },
                            singleLine = true,
                            label = { Text("Username") },
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                            shape = CardShape,
                            colors = fieldColors(),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = nntpPass,
                            onValueChange = { nntpPass = it },
                            singleLine = true,
                            label = { Text("Password") },
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
                            shape = CardShape,
                            colors = fieldColors(),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = nntpName,
                            onValueChange = { nntpName = it },
                            singleLine = true,
                            label = { Text("Label (optional)") },
                            shape = CardShape,
                            colors = fieldColors(),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        HeroPrimaryButton(
                            text = if (busy) "Saving…" else "Save NNTP Server",
                            enabled = !busy && nntpHost.isNotBlank(),
                            shape = PillShape,
                            onClick = {
                                val portVal = nntpPort.toIntOrNull()?.coerceIn(1, 65535) ?: if (nntpTls) 563 else 119
                                val connVal = nntpConnections.toIntOrNull()?.coerceIn(1, 32) ?: 4
                                val nextSrv = ExternalUsenetServerConfig(
                                    name = nntpName.trim().ifBlank { nntpHost.trim() },
                                    enabled = true,
                                    host = nntpHost.trim(),
                                    port = portVal,
                                    tls = nntpTls,
                                    username = nntpUser.trim(),
                                    connections = connVal,
                                )
                                val updated = current.usenet.servers + nextSrv
                                saveUsenetServers(
                                    updated = updated,
                                    addedPass = nntpPass.takeIf { it.isNotEmpty() }?.let { updated.lastIndex to it },
                                    msg = "Added NNTP server ${nextSrv.displayName}.",
                                )
                                nntpHost = ""
                                nntpName = ""
                                nntpUser = ""
                                nntpPass = ""
                                showAddNntp = false
                            },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }

                // HTTP Usenet Bridge
                Text("HTTP Usenet Bridge", color = Dim, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .toggleable(value = bridgeEnabled, role = Role.Switch, onValueChange = { bridgeEnabled = it }),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Enable HTTP Usenet bridge", color = Ink, fontSize = 13.5.sp, modifier = Modifier.weight(1f))
                    Switch(checked = bridgeEnabled, onCheckedChange = null, colors = SwitchDefaults.colors(checkedTrackColor = Brand))
                }
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    USENET_BRIDGE_TYPES.forEach { bt ->
                        SelectableChipPill(
                            label = bt.uppercase(Locale.ROOT),
                            selected = bridgeType == bt,
                            onClick = { bridgeType = bt },
                        )
                    }
                }
                OutlinedTextField(
                    value = bridgeUrl,
                    onValueChange = { bridgeUrl = it },
                    singleLine = true,
                    label = { Text("Bridge URL") },
                    placeholder = { Text("http://192.168.1.10:3000") },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = bridgeKey,
                    onValueChange = { bridgeKey = it },
                    singleLine = true,
                    label = { Text("Bridge API Key") },
                    placeholder = { Text(if (current.usenet.bridge.hasApiKey) current.usenet.bridge.apiKeyPreview.ifBlank { "Saved" } else "Optional") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                HeroPrimaryButton(
                    text = if (busy) "Saving…" else "Save Usenet Bridge",
                    enabled = !busy,
                    shape = PillShape,
                    onClick = {
                        val srvArr = JSONArray().apply { current.usenet.servers.forEach { put(it.toPatchJson()) } }
                        val bridgePatch = current.usenet.bridge.copy(
                            enabled = bridgeEnabled,
                            type = bridgeType,
                            url = bridgeUrl.trim(),
                        ).toPatchJson(apiKey = bridgeKey.trim().takeIf { it.isNotEmpty() })
                        val patch = JSONObject().put(
                            "usenet",
                            JSONObject().put("servers", srvArr).put("bridge", bridgePatch),
                        )
                        model.updateExternalConfig(patch, successMessage = "Usenet bridge saved.")
                        bridgeKey = ""
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        HorizontalDivider(color = Line.copy(alpha = 0.55f))

        // --- 4. EMBEDDED BITTORRENT ENGINE ---
        val torrentMode = caps.torrentMode.ifBlank { caps.torrent.mode }
        val torrentModeLabel = when (torrentMode.lowercase(Locale.ROOT)) {
            "embedded" -> "Embedded"
            "http-engine" -> "HTTP Engine"
            "disabled" -> "Disabled"
            else -> if (torrentEnabled) "Configured" else "Off"
        }
        CollapsibleSubsectionHeader(
            title = "Embedded BitTorrent Engine",
            summary = when {
                caps.torrent.available || caps.torrentAvailable -> "$torrentModeLabel · Ready"
                torrentEnabled -> torrentModeLabel
                else -> "Off"
            },
            expanded = showTorrent,
            onToggle = { showTorrent = !showTorrent },
        )
        AnimatedVisibility(showTorrent) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                val statusParts = buildList {
                    add("Mode: $torrentModeLabel")
                    add("Active: ${caps.torrent.activeTorrents}")
                    if (caps.torrent.cacheMaxBytes > 0L) {
                        add("Cache: ${formatBytes(caps.torrent.cacheBytes)} / ${formatBytes(caps.torrent.cacheMaxBytes)}")
                    }
                    add(if (caps.torrent.seedingEnabled) "Seeding on" else "Seeding off")
                }
                Text(
                    text = statusParts.joinToString(" · "),
                    color = if (caps.torrent.available || caps.torrentAvailable) Accent else Dim,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(ControlShape)
                        .background(CardElevated)
                        .border(0.5.dp, GlassBorder, ControlShape)
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .toggleable(value = torrentEnabled, role = Role.Switch, onValueChange = { torrentEnabled = it }),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("Enable embedded BitTorrent streaming", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        Text("Stream magnets in-process with byte-range seeking and multi-file episode selection.", color = Dim, fontSize = 12.sp)
                    }
                    Switch(checked = torrentEnabled, onCheckedChange = null, colors = SwitchDefaults.colors(checkedTrackColor = Brand))
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = torrentCacheMaxMb,
                        onValueChange = { torrentCacheMaxMb = it.filter(Char::isDigit) },
                        singleLine = true,
                        label = { Text("Cache Max (MB)") },
                        placeholder = { Text("512") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.weight(1f),
                    )
                    OutlinedTextField(
                        value = torrentMaxConnections,
                        onValueChange = { torrentMaxConnections = it.filter(Char::isDigit) },
                        singleLine = true,
                        label = { Text("Max Connections") },
                        placeholder = { Text("64") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.weight(1f),
                    )
                }
                val effectiveDht = if (privateRouting) false else torrentDhtEnabled
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .toggleable(
                            value = effectiveDht,
                            enabled = !privateRouting,
                            role = Role.Switch,
                            onValueChange = { torrentDhtEnabled = it },
                        ),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("Enable BitTorrent DHT", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        Text(
                            text = if (privateRouting) {
                                "Disabled while Private DHT routing is active."
                            } else {
                                "Discover swarm peers via BitTorrent DHT in addition to trackers."
                            },
                            color = Dim,
                            fontSize = 12.sp,
                        )
                    }
                    Switch(
                        checked = effectiveDht,
                        onCheckedChange = null,
                        enabled = !privateRouting,
                        colors = SwitchDefaults.colors(checkedTrackColor = Brand),
                    )
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .toggleable(value = torrentSeedingEnabled, role = Role.Switch, onValueChange = { torrentSeedingEnabled = it }),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("Enable seeding", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        Text("Upload cached pieces back to torrent peers up to your upload and ratio limits.", color = Dim, fontSize = 12.sp)
                    }
                    Switch(checked = torrentSeedingEnabled, onCheckedChange = null, colors = SwitchDefaults.colors(checkedTrackColor = Brand))
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = torrentMaxUploadKbps,
                        onValueChange = { torrentMaxUploadKbps = it.filter(Char::isDigit) },
                        singleLine = true,
                        label = { Text("Max Upload (KB/s)") },
                        placeholder = { Text("0 = unlimited") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.weight(1f),
                    )
                    OutlinedTextField(
                        value = torrentSeedRatioLimit,
                        onValueChange = { raw ->
                            torrentSeedRatioLimit = raw.filter { it.isDigit() || it == '.' }
                        },
                        singleLine = true,
                        label = { Text("Seed Ratio Limit") },
                        placeholder = { Text("1.0") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                        shape = CardShape,
                        colors = fieldColors(),
                        modifier = Modifier.weight(1f),
                    )
                }
                OutlinedTextField(
                    value = torrentEngineUrl,
                    onValueChange = { torrentEngineUrl = it },
                    singleLine = true,
                    label = { Text("External Engine URL (optional)") },
                    placeholder = { Text("Leave blank for embedded engine") },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    HeroPrimaryButton(
                        text = if (busy) "Saving…" else "Save BitTorrent",
                        enabled = !busy,
                        shape = PillShape,
                        onClick = {
                            val nextCfg = ExternalTorrentConfig(
                                enabled = torrentEnabled,
                                engineUrl = torrentEngineUrl.trim(),
                                cacheMaxMb = torrentCacheMaxMb.toIntOrNull() ?: current.torrent.cacheMaxMb,
                                maxConnections = torrentMaxConnections.toIntOrNull() ?: current.torrent.maxConnections,
                                seedingEnabled = torrentSeedingEnabled,
                                maxUploadKbps = torrentMaxUploadKbps.toIntOrNull() ?: current.torrent.maxUploadKbps,
                                seedRatioLimit = torrentSeedRatioLimit.toDoubleOrNull() ?: current.torrent.seedRatioLimit,
                                dhtEnabled = torrentDhtEnabled,
                            ).clamped()
                            torrentCacheMaxMb = nextCfg.cacheMaxMb.toString()
                            torrentMaxConnections = nextCfg.maxConnections.toString()
                            torrentMaxUploadKbps = nextCfg.maxUploadKbps.toString()
                            torrentSeedRatioLimit = nextCfg.seedRatioLimit.toString()
                            val patch = JSONObject().put("torrent", nextCfg.toPatchJson())
                            model.updateExternalConfig(patch, successMessage = "BitTorrent settings saved.")
                        },
                        modifier = Modifier.weight(1f),
                    )
                    CompactGlassPill(
                        text = "Test",
                        enabled = !testBusy && (torrentEnabled || torrentEngineUrl.isNotBlank()),
                        onClick = {
                            val testCfg = JSONObject()
                                .put("enabled", torrentEnabled)
                                .put("engineUrl", torrentEngineUrl.trim())
                            model.testExternalTarget(
                                targetKey = "torrent",
                                kind = "torrent",
                                config = testCfg,
                            )
                        },
                    )
                }
            }
        }

        HorizontalDivider(color = Line.copy(alpha = 0.55f))

        // --- 5. HOME RELAY HANDOFF ---
        CollapsibleSubsectionHeader(
            title = "Home Relay Handoff",
            summary = if (caps.homeRelayConfigured) "Connected" else "Off",
            expanded = showHomeRelay,
            onToggle = { showHomeRelay = !showHomeRelay },
        )
        AnimatedVisibility(showHomeRelay) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .toggleable(value = homeRelayEnabled, role = Role.Switch, onValueChange = { homeRelayEnabled = it }),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("Save external streams on Home Relay", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        Text("Delegate Save to PearTube jobs to your always-on home relay to preserve phone battery and storage.", color = Dim, fontSize = 12.sp)
                    }
                    Switch(checked = homeRelayEnabled, onCheckedChange = null, colors = SwitchDefaults.colors(checkedTrackColor = Brand))
                }
                OutlinedTextField(
                    value = homeRelayUrl,
                    onValueChange = { homeRelayUrl = it },
                    singleLine = true,
                    label = { Text("Home Relay URL") },
                    placeholder = { Text("http://192.168.1.20:8174") },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = homeRelayToken,
                    onValueChange = { homeRelayToken = it },
                    singleLine = true,
                    label = { Text("Owner API Token (optional)") },
                    placeholder = { Text(if (current.homeRelay.hasApiToken) current.homeRelay.apiTokenPreview.ifBlank { "Saved on device" } else "Bearer token if set") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    HeroPrimaryButton(
                        text = if (busy) "Saving…" else "Save Home Relay",
                        enabled = !busy,
                        shape = PillShape,
                        onClick = {
                            val hrPatch = current.homeRelay.copy(
                                enabled = homeRelayEnabled,
                                url = homeRelayUrl.trim(),
                            ).toPatchJson(apiToken = homeRelayToken.trim().takeIf { it.isNotEmpty() })
                            model.updateExternalConfig(
                                JSONObject().put("homeRelay", hrPatch),
                                successMessage = "Home Relay settings saved.",
                            )
                            homeRelayToken = ""
                        },
                        modifier = Modifier.weight(1f),
                    )
                    CompactGlassPill(
                        text = "Test",
                        enabled = !testBusy && homeRelayUrl.isNotBlank(),
                        onClick = {
                            val cfg = JSONObject().put("url", homeRelayUrl.trim()).apply {
                                if (homeRelayToken.isNotBlank()) put("apiToken", homeRelayToken.trim())
                            }
                            model.testExternalTarget(targetKey = "homeRelay", kind = "homeRelay", config = cfg)
                        },
                    )
                }
            }
        }

        HorizontalDivider(color = Line.copy(alpha = 0.55f))

        // --- 6. MAX RESOLUTION & RANKING ---
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                text = "Max resolution preference",
                color = Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                EXTERNAL_MAX_RESOLUTIONS.forEach { res ->
                    SelectableChipPill(
                        label = res,
                        selected = current.ranking.maxResolution.equals(res, ignoreCase = true),
                        enabled = !busy,
                        onClick = {
                            val updatedRanking = current.ranking.copy(maxResolution = res).toPatchJson()
                            model.updateExternalConfig(
                                JSONObject().put("ranking", updatedRanking),
                                successMessage = "Max resolution set to $res.",
                            )
                        },
                    )
                }
            }
            RankingToggleRow(
                title = "Prefer instant cached releases",
                checked = current.ranking.preferCached,
                enabled = !busy,
                onToggle = { next ->
                    val patch = JSONObject().put("ranking", current.ranking.copy(preferCached = next).toPatchJson())
                    model.updateExternalConfig(patch, successMessage = null)
                },
            )
            RankingToggleRow(
                title = "Prefer HDR / Dolby Vision",
                checked = current.ranking.preferHdr,
                enabled = !busy,
                onToggle = { next ->
                    val patch = JSONObject().put("ranking", current.ranking.copy(preferHdr = next).toPatchJson())
                    model.updateExternalConfig(patch, successMessage = null)
                },
            )
            RankingToggleRow(
                title = "Exclude CAM / TS releases",
                checked = current.ranking.excludeCam,
                enabled = !busy,
                onToggle = { next ->
                    val patch = JSONObject().put("ranking", current.ranking.copy(excludeCam = next).toPatchJson())
                    model.updateExternalConfig(patch, successMessage = null)
                },
            )
            RankingToggleRow(
                title = "Allow external providers with Private Routing",
                checked = current.allowExternalOverClearnet,
                enabled = !busy,
                onToggle = { next ->
                    model.updateExternalConfig(
                        JSONObject().put("allowExternalOverClearnet", next),
                        successMessage = null,
                    )
                },
            )
        }
    }
}

@Composable
private fun CollapsibleSubsectionHeader(
    title: String,
    summary: String,
    expanded: Boolean,
    onToggle: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(ControlShape)
            .clickable(onClick = onToggle)
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = title,
            color = Ink,
            fontSize = 14.5.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = summary,
            color = Dim,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Icon(
            imageVector = if (expanded) ChevronDownIcon else ChevronRightIcon,
            contentDescription = null,
            tint = Dim,
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun RankingToggleRow(
    title: String,
    checked: Boolean,
    enabled: Boolean,
    onToggle: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onToggle)
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = title,
            color = Ink,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.weight(1f),
        )
        Switch(
            checked = checked,
            onCheckedChange = null,
            enabled = enabled,
            colors = SwitchDefaults.colors(checkedTrackColor = Brand),
        )
    }
}

@Composable
private fun SelectableChipPill(
    label: String,
    selected: Boolean,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(if (selected) Pearl else GlassBg)
            .then(
                if (selected) Modifier else Modifier.border(0.75.dp, GlassBorder, PillShape),
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (selected) PearlInk else Dim,
            fontSize = 12.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
        )
    }
}

@Composable
internal fun SourceBadgePill(
    text: String,
    containerColor: Color,
    contentColor: Color,
    borderColor: Color,
) {
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(containerColor)
            .border(0.75.dp, borderColor, PillShape)
            .padding(horizontal = 8.dp, vertical = 3.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = contentColor,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun CompactPearlPill(
    text: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector? = null,
    busy: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .clip(PillShape)
            .background(if (enabled) Pearl else Pearl.copy(alpha = 0.35f))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (busy) {
            CircularProgressIndicator(color = PearlInk, strokeWidth = 1.75.dp, modifier = Modifier.size(13.dp))
        } else if (icon != null) {
            Icon(icon, null, tint = PearlInk, modifier = Modifier.size(14.dp))
        }
        Text(
            text = text,
            color = PearlInk,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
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
            .background(GlassBg)
            .border(0.75.dp, GlassBorder, PillShape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 7.dp),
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
private fun CompactDangerPill(
    text: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .clip(PillShape)
            .background(GlassBg)
            .border(0.75.dp, GlassBorder, PillShape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = if (enabled) Danger else Dim,
            fontSize = 11.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}
