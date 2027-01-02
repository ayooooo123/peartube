package com.peartube.receiver

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.DebridProviderType
import com.peartube.app.EXTERNAL_MAX_RESOLUTIONS
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalDebridConfig
import com.peartube.app.ExternalHomeRelayConfig
import com.peartube.app.ExternalIndexerConfig
import com.peartube.app.ExternalRankingConfig
import com.peartube.app.ExternalTorrentConfig
import com.peartube.app.ExternalUsenetBridgeConfig
import com.peartube.app.ExternalUsenetServerConfig
import com.peartube.app.IndexerProviderType
import com.peartube.shared.formatBytes
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject

private val USENET_BRIDGE_TYPES = listOf("nzbdav", "altmount", "sabnzbd")

internal const val TV_TEST_KIND_DEBRID = "debrid"
internal const val TV_TEST_KIND_INDEXER = "indexer"
internal const val TV_TEST_KIND_USENET = "usenet"
internal const val TV_TEST_KIND_TORRENT = "torrent"
internal const val TV_TEST_KIND_HOME_RELAY = "homeRelay"

private fun JSONObject.putTrimmedIfNotEmpty(key: String, value: String) {
    val clean = value.trim()
    if (clean.isNotEmpty()) put(key, clean)
}

internal fun buildDebridAddPatch(
    existing: List<ExternalDebridConfig>,
    type: DebridProviderType,
    name: String,
    apiKey: String,
    baseUrl: String,
): JSONObject = JSONObject().put(
    "debrid",
    JSONArray(
        existing.map { it.toPatchJson() } + ExternalDebridConfig(
            type = type.id,
            name = name.trim(),
            baseUrl = baseUrl.trim(),
        ).toPatchJson(apiKey = apiKey.trim()),
    ),
)

internal fun buildIndexerAddPatch(
    existing: List<ExternalIndexerConfig>,
    type: IndexerProviderType,
    name: String,
    url: String,
    apiKey: String,
): JSONObject = JSONObject().put(
    "indexers",
    JSONArray(
        existing.map { it.toPatchJson() } + ExternalIndexerConfig(
            type = type.id,
            name = name.trim(),
            url = url.trim(),
        ).toPatchJson(apiKey = apiKey.trim().takeIf { it.isNotEmpty() }),
    ),
)

internal fun buildNntpAddPatch(
    existing: List<ExternalUsenetServerConfig>,
    host: String,
    port: Int,
    tls: Boolean,
    username: String,
    password: String,
): JSONObject = JSONObject().put(
    "usenet",
    JSONObject().put(
        "servers",
        JSONArray(
            existing.map { it.toPatchJson() } + ExternalUsenetServerConfig(
                host = host.trim(),
                port = port,
                tls = tls,
                username = username.trim(),
            ).toPatchJson(password = password.takeIf { it.isNotEmpty() }),
        ),
    ),
)

internal fun buildDebridTestConfig(type: String, apiKey: String, baseUrl: String = ""): JSONObject =
    JSONObject().apply {
        put("type", type.trim().lowercase())
        putTrimmedIfNotEmpty("apiKey", apiKey)
        putTrimmedIfNotEmpty("baseUrl", baseUrl)
    }

internal fun buildIndexerTestConfig(type: String, url: String, apiKey: String = ""): JSONObject =
    JSONObject().apply {
        put("type", type.trim().lowercase())
        val resolvedUrl = url.trim().ifBlank {
            if (type.equals(IndexerProviderType.Nyaa.id, ignoreCase = true)) "https://nyaa.si" else ""
        }
        putTrimmedIfNotEmpty("url", resolvedUrl)
        putTrimmedIfNotEmpty("apiKey", apiKey)
    }

internal fun buildTorrentTestConfig(engineUrl: String, enabled: Boolean = true): JSONObject =
    JSONObject().apply {
        put("enabled", enabled)
        putTrimmedIfNotEmpty("engineUrl", engineUrl)
    }

internal fun buildHomeRelayTestConfig(url: String, apiToken: String): JSONObject =
    JSONObject().apply {
        putTrimmedIfNotEmpty("url", url)
        putTrimmedIfNotEmpty("apiToken", apiToken)
    }

@Composable
fun TvSourcesPickerOverlay(model: TvModel) {
    val searchState by model.externalSearchState.collectAsState()
    val externalConfig by model.externalConfig.collectAsState()
    val resolvingId by model.resolvingCandidateId.collectAsState()
    val savingId by model.savingCandidateId.collectAsState()
    val firstRunState by model.firstRunState.collectAsState()
    val isGuest = firstRunState.accountMode.isGuestLike
    val target = searchState.target ?: return
    val result = searchState.result
    val debridCount = externalConfig?.capabilities?.debridCount ?: 0
    val playable = remember(result) { result?.candidates.orEmpty().filterNot { it.rejected } }
    val rejected = remember(result) { result?.candidates.orEmpty().filter { it.rejected } }
    var showRejected by remember(target) { mutableStateOf(false) }
    val nothingFound = !searchState.busy && result != null && result.peartube.isEmpty && playable.isEmpty()
    val lateHit = result?.peartube?.global?.firstOrNull()?.takeIf { !searchState.busy }
    val refreshFocus = remember { FocusRequester() }
    val lateHitFocus = remember { FocusRequester() }
    // The empty view takes its focused button with it when it leaves: hand the focus on, or the remote loses it.
    var emptyViewFocused by remember { mutableStateOf(false) }
    val focusLost = !nothingFound && emptyViewFocused
    LaunchedEffect(nothingFound) {
        if (!focusLost) return@LaunchedEffect
        withFrameNanos {}
        (if (lateHit != null) lateHitFocus else refreshFocus).tryRequestFocus()
    }

    TvModalOverlay(
        title = "Sources · ${target.displayTitle}",
        subtitle = "Choose a copy by its quality, language and where it comes from.",
        onDismiss = model::closeSourcesPicker,
        maxWidth = 920.dp,
        headerAction = {
            TvFocusButton(
                label = "Refresh",
                busy = searchState.busy,
                onClick = model::refreshSourcesPicker,
                modifier = Modifier.focusRequester(refreshFocus),
            )
        },
    ) {
        if (searchState.busy) {
            Row(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(TvSurface).padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                CircularProgressIndicator(color = TvAccent, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                Text("Looking for copies…", color = TvInk, fontSize = 14.sp)
            }
        }

        searchState.error?.takeIf { it.isNotBlank() }?.let { err ->
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                TvBanner(text = err, isError = true)
                TvFocusButton("Open Provider Settings", onClick = { model.openTabFromOverlay(TvTab.Providers) })
            }
        }

        LazyColumn(
            modifier = Modifier.weight(1f, fill = false).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (result != null && !result.peartube.isEmpty) {
                item { Text("On PearTube", color = TvAccent, fontSize = 14.sp, fontWeight = FontWeight.Bold) }
                items(result.peartube.library, key = { "lib_${it.key}" }) { entry ->
                    TvActionListRow(title = entry.title, subtitle = tvCopyLine(entry), cornerRadius = 14.dp, padding = 14.dp, subtitleSize = 13.sp) {
                        TvFocusButton("Play", primary = true, onClick = { model.playPickerLibraryEntry(entry) })
                    }
                }
                // Two copies of one video in a blob share id and title; the engine's key names the byte range.
                items(result.peartube.global, key = { "glob_${it.key}" }) { hit ->
                    TvActionListRow(
                        title = hit.title,
                        subtitle = tvSharedLine(hit.title, hit.size, hit.relays),
                        cornerRadius = 14.dp,
                        padding = 14.dp,
                        subtitleSize = 13.sp,
                    ) {
                        TvFocusButton(
                            "Play",
                            primary = true,
                            onClick = { model.playExternalGlobalHit(hit) },
                            modifier = if (hit == lateHit) Modifier.focusRequester(lateHitFocus) else Modifier,
                        )
                    }
                }
            }

            if (playable.isNotEmpty()) {
                item { Text("Other versions online (${playable.size})", color = TvInk, fontSize = 14.sp, fontWeight = FontWeight.Bold) }
                if (isGuest) {
                    item {
                        TvGuestChannelGate(
                            onLinkTv = {
                                model.closeSourcesPicker()
                                model.startLinkCandidate()
                            },
                            containerColor = TvSurface,
                        )
                    }
                }
                items(playable, key = { it.id }) { cand ->
                    val localTorrentOnly = cand.kind.equals("magnet", ignoreCase = true) && !cand.cached && debridCount == 0
                    val canSaveRelay = !isGuest && result?.homeRelayConfigured == true && !localTorrentOnly
                    TvExternalCandidateRow(
                        candidate = cand,
                        resolving = resolvingId == cand.id || searchState.resolvingCandidateId == cand.id,
                        saving = savingId == cand.id || searchState.savingCandidateId == cand.id,
                        homeRelayConfigured = canSaveRelay,
                        onPlay = { model.playExternalCandidate(cand) },
                        onSaveLocal = if (isGuest) null else ({ model.saveExternalCandidate(cand, target = "local") }),
                        onSaveRelay = if (canSaveRelay) ({ model.saveExternalCandidate(cand, target = "relay") }) else null,
                        containerColor = TvSurface,
                    )
                }
            } else if (nothingFound) {
                item {
                    TvCardSection(
                        modifier = Modifier.onFocusChanged { emptyViewFocused = it.hasFocus },
                        cornerRadius = 14.dp,
                        level = TvSurface,
                        spacing = 8.dp,
                    ) {
                        val looking = searchState.stillLooking
                        Text(
                            if (looking) "Still looking for copies…" else "No playable releases found",
                            color = TvInk,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            if (looking) {
                                "PearTube is still connecting to relays. This can take a few seconds after the app starts."
                            } else {
                                "Embedded BitTorrent and PearTube's P2P magnet index work out of the box. Configure a Debrid provider, Indexer, or Usenet bridge in Providers for additional releases."
                            },
                            color = TvDim,
                            fontSize = 13.sp,
                        )
                        // The same buttons in both states: a swapped button drops the focus of the remote.
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            TvFocusButton("Retry", primary = true, onClick = model::refreshSourcesPicker)
                            TvFocusButton("Configure Providers", onClick = { model.openTabFromOverlay(TvTab.Providers) })
                        }
                    }
                }
            }

            if (rejected.isNotEmpty()) {
                item {
                    TvFocusButton(
                        label = if (showRejected) "Hide filtered releases (${rejected.size})" else "Show filtered releases (${rejected.size})",
                        onClick = { showRejected = !showRejected },
                    )
                }
                if (showRejected) {
                    items(rejected, key = { "rej_${it.id}" }) { cand ->
                        TvActionListRow(
                            title = cand.displayTitle,
                            subtitle = cand.rejectedReason.ifBlank { "Filtered by ranking rules" },
                            titleColor = TvDim,
                            titleSize = 14.sp,
                            subtitleColor = TvWarn,
                        ) {
                            TvFocusButton("Play Anyway", onClick = { model.playExternalCandidate(cand) })
                        }
                    }
                }
            }

            val noticeLines = (
                result?.errors.orEmpty().mapNotNull { err ->
                    val msg = err.message.trim()
                    if (msg.isEmpty()) null else "${err.indexer.ifBlank { "Indexer" }}: $msg"
                } + result?.warnings.orEmpty()
                ).distinct()
            if (noticeLines.isNotEmpty()) {
                item {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("Indexer Notices", color = TvWarn, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                        noticeLines.forEach { Text(it, color = TvDim, fontSize = 12.sp) }
                    }
                }
            }
        }
    }
}

@Composable
fun TvExternalCandidateRow(
    candidate: ExternalCandidate,
    resolving: Boolean,
    saving: Boolean,
    homeRelayConfigured: Boolean,
    onPlay: () -> Unit,
    onSaveLocal: (() -> Unit)?,
    onSaveRelay: (() -> Unit)?,
    containerColor: Color = TvCardElevated,
) {
    val given = candidate.resolution.ifBlank { candidate.quality }
    val qualityTag = tvReleaseQuality(given).ifEmpty { given }.ifBlank { "Video" }
    val innerTone = if (containerColor == TvSurface) TvBg.copy(alpha = 0.55f) else TvSurface
    Row(
        Modifier.fillMaxWidth().tvPanel(RoundedCornerShape(14.dp), containerColor).padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(
            modifier = Modifier
                .width(74.dp)
                .tvPanel(RoundedCornerShape(10.dp), if (candidate.cached) TvBrandSoft.copy(alpha = 0.90f) else innerTone)
                .padding(horizontal = 8.dp, vertical = 14.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(qualityTag, color = TvWhite, fontSize = 13.sp, fontWeight = FontWeight.ExtraBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(candidate.displayTitle, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(tvCandidateLine(candidate), color = if (candidate.cached) TvAccent else TvInk, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (candidate.cached) {
                    (candidate.cachedProviders.ifEmpty { candidate.cachedBy }).firstOrNull()?.let { TvMediaChip(label = it, highlight = true) }
                }
                candidate.badges.take(4).forEach { TvMediaChip(label = it, restColor = innerTone) }
                candidate.fileIdx?.let { TvMediaChip(label = "File #$it", restColor = innerTone) }
            }
            val displayIndexers = if (candidate.isP2pMagnet) {
                candidate.indexers.filterNot { it.equals("PearTube P2P", ignoreCase = true) }
            } else {
                candidate.indexers
            }
            val meta = listOfNotNull(
                candidate.sizeBytes.takeIf { it > 0L }?.let(::formatBytes),
                displayIndexers.takeIf { it.isNotEmpty() }?.joinToString(", "),
            ).joinToString(" · ")
            if (meta.isNotBlank()) {
                Text(meta, color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            TvFocusButton("Play", primary = true, busy = resolving, onClick = onPlay)
            if (homeRelayConfigured && onSaveRelay != null) {
                TvFocusButton("Save Relay", busy = saving, onClick = onSaveRelay)
            }
            if (onSaveLocal != null) {
                TvFocusButton("Save", busy = saving, onClick = onSaveLocal)
            }
        }
    }
}

@Composable
private fun TvProviderFormBox(content: @Composable ColumnScope.() -> Unit) {
    TvCardSection(padding = 14.dp, spacing = 10.dp, cornerRadius = 14.dp, level = TvSurface, content = content)
}

@Composable
fun TvProvidersScreen(model: TvModel) {
    val cfg by model.externalConfig.collectAsState()
    val appSettings by model.settings.collectAsState()
    val busy by model.externalConfigBusy.collectAsState()
    val testBusy by model.externalTestBusy.collectAsState()
    val testResult by model.externalTestResult.collectAsState()
    val configErr by model.externalConfigError.collectAsState()
    val privateRouting = appSettings.privateRouting

    var showAddDebrid by remember { mutableStateOf(false) }
    var debridType by remember { mutableStateOf(DebridProviderType.RealDebrid) }
    var debridName by remember { mutableStateOf("") }
    var debridKey by remember { mutableStateOf("") }
    var debridBaseUrl by remember { mutableStateOf("") }

    var showAddIndexer by remember { mutableStateOf(false) }
    var indexerType by remember { mutableStateOf(IndexerProviderType.Stremio) }
    var indexerName by remember { mutableStateOf("") }
    var indexerUrl by remember { mutableStateOf("") }
    var indexerKey by remember { mutableStateOf("") }

    var showAddNntp by remember { mutableStateOf(false) }
    var nntpHost by remember { mutableStateOf("") }
    var nntpPort by remember { mutableStateOf("563") }
    var nntpTls by remember { mutableStateOf(true) }
    var nntpUser by remember { mutableStateOf("") }
    var nntpPass by remember { mutableStateOf("") }

    var bridgeEnabled by remember(cfg) { mutableStateOf(cfg?.usenet?.bridge?.enabled ?: false) }
    var bridgeType by remember(cfg) { mutableStateOf(cfg?.usenet?.bridge?.type ?: "nzbdav") }
    var bridgeUrl by remember(cfg) { mutableStateOf(cfg?.usenet?.bridge?.url ?: "") }
    var bridgeKey by remember { mutableStateOf("") }

    var torrentEnabled by remember(cfg) { mutableStateOf(cfg?.torrent?.enabled ?: true) }
    var torrentEngineUrl by remember(cfg) { mutableStateOf(cfg?.torrent?.engineUrl ?: "") }
    var torrentCacheMaxMb by remember(cfg) { mutableStateOf((cfg?.torrent?.cacheMaxMb ?: 512).toString()) }
    var torrentMaxConnections by remember(cfg) { mutableStateOf((cfg?.torrent?.maxConnections ?: 64).toString()) }
    var torrentSeedingEnabled by remember(cfg) { mutableStateOf(cfg?.torrent?.seedingEnabled ?: false) }
    var torrentMaxUploadKbps by remember(cfg) { mutableStateOf((cfg?.torrent?.maxUploadKbps ?: 0).toString()) }
    var torrentSeedRatioLimit by remember(cfg) { mutableStateOf((cfg?.torrent?.seedRatioLimit ?: 1.0).toString()) }
    var torrentDhtEnabled by remember(cfg) { mutableStateOf(cfg?.torrent?.dhtEnabled ?: true) }
    var shareMagnetIndex by remember(cfg) { mutableStateOf(cfg?.shareMagnetIndex ?: true) }

    var relayEnabled by remember(cfg) { mutableStateOf(cfg?.homeRelay?.enabled ?: false) }
    var relayUrl by remember(cfg) { mutableStateOf(cfg?.homeRelay?.url ?: "") }
    var relayToken by remember { mutableStateOf("") }

    var maxRes by remember(cfg) { mutableStateOf(cfg?.ranking?.maxResolution ?: "2160p") }
    var preferCached by remember(cfg) { mutableStateOf(cfg?.ranking?.preferCached ?: true) }
    var preferHdr by remember(cfg) { mutableStateOf(cfg?.ranking?.preferHdr ?: true) }
    var excludeCam by remember(cfg) { mutableStateOf(cfg?.ranking?.excludeCam ?: true) }
    var allowClearnet by remember(cfg) { mutableStateOf(cfg?.allowExternalOverClearnet ?: false) }

    val reloadFocus = remember { FocusRequester() }
    val providersListState = rememberLazyListState()
    LaunchedEffect(Unit) {
        if (cfg == null) model.loadExternalConfig()
        delay(180)
        reloadFocus.tryRequestFocus()
        providersListState.scrollToItem(0)
    }

    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        TvSectionHeader(
            title = "Providers & Sources",
            subtitle = "Debrid, Indexers, Usenet, Direct Torrent, Home Relay handoff, and Ranking.",
            trailing = {
                TvFocusButton("Reload", busy = busy, modifier = Modifier.focusRequester(reloadFocus), onClick = model::loadExternalConfig)
            },
        )
        LazyColumn(
            state = providersListState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            contentPadding = PaddingValues(top = 2.dp, bottom = 28.dp),
        ) {
            configErr?.let { err -> item { TvBanner(text = err, isError = true) } }
            testResult?.let { (target, outcome) -> item { TvBanner(text = "[$target] ${outcome.detail}", isError = !outcome.ok) } }

            item {
                val caps = cfg?.capabilities
                val torrentMode = caps?.torrentMode?.ifBlank { caps.torrent.mode }.orEmpty()
                val torrentReady = caps?.torrentAvailable == true || caps?.torrent?.available == true
                val torrentBadgeText = when {
                    torrentReady && torrentMode.equals("http-engine", ignoreCase = true) -> "Torrent: HTTP Engine"
                    torrentReady -> "Torrent: Embedded"
                    else -> "Torrent: Off"
                }
                Row(
                    Modifier.fillMaxWidth().tvPanel(RoundedCornerShape(16.dp)).padding(16.dp).horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    val ready = caps?.ready == true || torrentReady
                    TvBadge(if (ready) "External Streaming Ready" else "Needs Provider", if (ready) TvAccent else TvWarn, if (ready) TvAccentSoft else TvWarnSoft)
                    TvBadge("Debrid: ${caps?.debridCount ?: 0}", TvInfo, TvInfoSoft)
                    TvBadge("Indexers: ${caps?.indexerCount ?: 0}", TvInfo, TvInfoSoft)
                    TvBadge("Usenet: ${if (caps?.usenetReady == true) "Ready" else "Off"}", TvDim, TvSurface)
                    TvBadge(torrentBadgeText, if (torrentReady) TvAccent else TvDim, if (torrentReady) TvAccentSoft else TvSurface)
                    val p2pOn = caps?.p2pMagnetIndex == true
                    TvBadge("P2P Index: ${if (p2pOn) "On" else "Off"}", if (p2pOn) TvBrand else TvDim, if (p2pOn) TvBrandSoft else TvSurface)
                    TvBadge("Home Relay: ${if (caps?.homeRelayConfigured == true) "Connected" else "Off"}", TvDim, TvSurface)
                }
            }

            item {
                TvCardSection(spacing = 10.dp) {
                    TvSectionHeader(
                        title = "P2P Magnet Index",
                        subtitle = if (privateRouting) "Paused automatically while Private Routing is active."
                        else "Share normalized magnet links across PearTube's P2P search network.",
                    )
                    TvSwitchRow(
                        title = "Share P2P magnet index",
                        checked = if (privateRouting) false else shareMagnetIndex,
                        onToggle = { next ->
                            if (!privateRouting) {
                                shareMagnetIndex = next
                                model.updateExternalConfig(
                                    JSONObject().put("shareMagnetIndex", next),
                                    if (next) "P2P magnet indexing enabled" else "P2P magnet indexing paused",
                                )
                            }
                        },
                    )
                }
            }

            item {
                TvCardSection {
                    TvSectionHeader(
                        title = "Debrid Providers",
                        subtitle = "Instant cached streaming via Real-Debrid, TorBox, AllDebrid, Premiumize, Debrid-Link, or Torrin.",
                        trailing = { TvFocusButton(if (showAddDebrid) "Cancel" else "Add Debrid", onClick = { showAddDebrid = !showAddDebrid }) },
                    )
                    val debrids = cfg?.debrid.orEmpty()
                    debrids.forEach { d ->
                        val sub = listOfNotNull(
                            DebridProviderType.labelFor(d.type),
                            d.apiKeyPreview.takeIf { it.isNotBlank() },
                            if (!d.enabled) "Disabled" else null,
                        ).joinToString(" · ")
                        TvActionListRow(d.displayName, sub) {
                            TvFocusButton("Test", busy = testBusy, onClick = { model.testExternalTarget("debrid:${d.displayName}", "debrid", id = d.id) })
                            TvFocusButton(if (d.enabled) "Disable" else "Enable", onClick = {
                                val updated = debrids.map { if (it.id == d.id) it.copy(enabled = !it.enabled).toPatchJson() else it.toPatchJson() }
                                model.updateExternalConfig(JSONObject().put("debrid", JSONArray(updated)))
                            })
                            TvFocusButton("Remove", accent = TvDanger, onClick = {
                                val updated = debrids.filterNot { it.id == d.id }.map { it.toPatchJson() }
                                model.updateExternalConfig(JSONObject().put("debrid", JSONArray(updated)), "Removed ${d.displayName}")
                            })
                        }
                    }
                    if (showAddDebrid) {
                        TvProviderFormBox {
                            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                DebridProviderType.entries.forEach { t ->
                                    TvFilterChip(t.label, selected = debridType == t, onClick = { debridType = t }, restColor = TvCardElevated)
                                }
                            }
                            TvTextField(debridName, { debridName = it }, "Display name (optional)")
                            TvTextField(debridKey, { debridKey = it }, "API Key / Token", secret = true)
                            if (debridType == DebridProviderType.Torrin) {
                                TvTextField(debridBaseUrl, { debridBaseUrl = it }, "Torrin Base URL (http://...)")
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvFocusButton("Save Debrid Provider", primary = true, busy = busy, onClick = {
                                    model.updateExternalConfig(
                                        buildDebridAddPatch(debrids, debridType, debridName, debridKey, debridBaseUrl),
                                        "Added ${debridType.label}",
                                    ) {
                                        debridName = ""
                                        debridKey = ""
                                        debridBaseUrl = ""
                                        showAddDebrid = false
                                    }
                                })
                                TvFocusButton("Test", busy = testBusy, enabled = debridKey.isNotBlank(), onClick = {
                                    model.testExternalTarget("debrid:new", TV_TEST_KIND_DEBRID, config = buildDebridTestConfig(debridType.id, debridKey, debridBaseUrl))
                                })
                            }
                        }
                    }
                }
            }

            item {
                TvCardSection {
                    TvSectionHeader(
                        title = "Indexers & Scrapers",
                        subtitle = "Stremio add-on manifests, Torznab, Newznab, Zilean, or Nyaa.",
                        trailing = { TvFocusButton(if (showAddIndexer) "Cancel" else "Add Indexer", onClick = { showAddIndexer = !showAddIndexer }) },
                    )
                    val indexers = cfg?.indexers.orEmpty()
                    indexers.forEach { idx ->
                        TvActionListRow(idx.displayName, "${IndexerProviderType.labelFor(idx.type)} · ${idx.url}") {
                            TvFocusButton("Test", busy = testBusy, onClick = { model.testExternalTarget("indexer:${idx.displayName}", "indexer", id = idx.id) })
                            TvFocusButton("Remove", accent = TvDanger, onClick = {
                                val updated = indexers.filterNot { it.id == idx.id }.map { it.toPatchJson() }
                                model.updateExternalConfig(JSONObject().put("indexers", JSONArray(updated)), "Removed ${idx.displayName}")
                            })
                        }
                    }
                    if (showAddIndexer) {
                        TvProviderFormBox {
                            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                IndexerProviderType.entries.forEach { t ->
                                    TvFilterChip(t.label, selected = indexerType == t, onClick = { indexerType = t }, restColor = TvCardElevated)
                                }
                            }
                            TvTextField(indexerName, { indexerName = it }, "Name (optional)")
                            TvTextField(indexerUrl, { indexerUrl = it }, indexerType.urlPlaceholder)
                            TvTextField(indexerKey, { indexerKey = it }, "API Key (if required)", secret = true)
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvFocusButton("Save Indexer", primary = true, busy = busy, onClick = {
                                    model.updateExternalConfig(
                                        buildIndexerAddPatch(indexers, indexerType, indexerName, indexerUrl, indexerKey),
                                        "Added ${indexerType.label} indexer",
                                    ) {
                                        indexerName = ""
                                        indexerUrl = ""
                                        indexerKey = ""
                                        showAddIndexer = false
                                    }
                                })
                                TvFocusButton(
                                    "Test",
                                    busy = testBusy,
                                    enabled = indexerType == IndexerProviderType.Nyaa || indexerUrl.isNotBlank(),
                                    onClick = {
                                        model.testExternalTarget("indexer:new", TV_TEST_KIND_INDEXER, config = buildIndexerTestConfig(indexerType.id, indexerUrl, indexerKey))
                                    },
                                )
                            }
                        }
                    }
                }
            }

            item {
                TvCardSection {
                    TvSectionHeader(
                        title = "Usenet (NNTP & HTTP Bridge)",
                        subtitle = "Direct NNTP servers or an external NZBDav / AltMount / SABnzbd bridge.",
                        trailing = { TvFocusButton(if (showAddNntp) "Cancel" else "Add NNTP Server", onClick = { showAddNntp = !showAddNntp }) },
                    )
                    val servers = cfg?.usenet?.servers.orEmpty()
                    servers.forEach { srv ->
                        TvActionListRow(srv.displayName, "${srv.host}:${srv.port} · ${if (srv.tls) "TLS" else "Plain"} · ${srv.connections} conns") {
                            TvFocusButton("Test", busy = testBusy, onClick = { model.testExternalTarget("nntp:${srv.displayName}", TV_TEST_KIND_USENET, id = srv.id) })
                            TvFocusButton("Remove", accent = TvDanger, onClick = {
                                val updated = servers.filterNot { it.id == srv.id }.map { it.toPatchJson() }
                                model.updateExternalConfig(JSONObject().put("usenet", JSONObject().put("servers", JSONArray(updated))))
                            })
                        }
                    }
                    if (showAddNntp) {
                        TvProviderFormBox {
                            TvTextField(nntpHost, { nntpHost = it }, "NNTP Host (e.g. news.provider.com)")
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvTextField(nntpPort, { nntpPort = it }, "Port (563)", keyboardType = KeyboardType.Number, modifier = Modifier.width(150.dp))
                                TvSwitchRow("TLS", checked = nntpTls, onToggle = { nntpTls = it }, modifier = Modifier.weight(1f), containerColor = TvBg.copy(alpha = 0.50f))
                            }
                            TvTextField(nntpUser, { nntpUser = it }, "Username")
                            TvTextField(nntpPass, { nntpPass = it }, "Password", secret = true)
                            TvFocusButton("Save NNTP Server", primary = true, busy = busy, onClick = {
                                val resolvedPort = nntpPort.toIntOrNull() ?: if (nntpTls) 563 else 119
                                model.updateExternalConfig(
                                    buildNntpAddPatch(servers, nntpHost, resolvedPort, nntpTls, nntpUser, nntpPass),
                                    "Added NNTP server",
                                ) {
                                    nntpHost = ""
                                    nntpUser = ""
                                    nntpPass = ""
                                    showAddNntp = false
                                }
                            })
                        }
                    }
                    TvSwitchRow("Enable HTTP Usenet Bridge", checked = bridgeEnabled, onToggle = { bridgeEnabled = it })
                    if (bridgeEnabled) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            USENET_BRIDGE_TYPES.forEach { t ->
                                TvFilterChip(t.uppercase(), selected = bridgeType == t, onClick = { bridgeType = t })
                            }
                        }
                        TvTextField(bridgeUrl, { bridgeUrl = it }, "Bridge URL (e.g. http://192.168.1.10:3000)")
                        TvTextField(bridgeKey, { bridgeKey = it }, "Bridge API Key (leave blank to keep existing)", secret = true)
                    }
                    val patchObj = ExternalUsenetBridgeConfig(
                        enabled = bridgeEnabled,
                        type = bridgeType,
                        url = bridgeUrl,
                        hasApiKey = cfg?.usenet?.bridge?.hasApiKey ?: false,
                    ).toPatchJson(apiKey = bridgeKey.takeIf { it.isNotBlank() })
                    TvFocusButton("Save Usenet Bridge", primary = true, busy = busy, onClick = {
                        model.updateExternalConfig(JSONObject().put("usenet", JSONObject().put("bridge", patchObj)), "Usenet bridge saved") {
                            bridgeKey = ""
                        }
                    })
                }
            }

            item {
                val torrentCap = cfg?.capabilities?.torrent
                val modeRaw = cfg?.capabilities?.torrentMode?.ifBlank { torrentCap?.mode.orEmpty() }.orEmpty()
                val modeText = when (modeRaw.lowercase()) {
                    "embedded" -> "Embedded"
                    "http-engine" -> "HTTP Engine"
                    "disabled" -> "Disabled"
                    else -> if (torrentEnabled) "Configured" else "Off"
                }
                val statusSub = buildList {
                    add("Mode: $modeText")
                    add("Active: ${torrentCap?.activeTorrents ?: 0}")
                    if ((torrentCap?.cacheMaxBytes ?: 0L) > 0L) {
                        add("Cache: ${formatBytes(torrentCap?.cacheBytes ?: 0L)} / ${formatBytes(torrentCap?.cacheMaxBytes ?: 0L)}")
                    }
                    add(if (torrentCap?.seedingEnabled == true) "Seeding on" else "Seeding off")
                }.joinToString(" · ")
                TvCardSection {
                    TvSectionHeader("Embedded BitTorrent Engine", statusSub)
                    TvSwitchRow("Enable Embedded BitTorrent", checked = torrentEnabled, onToggle = { torrentEnabled = it })
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        TvTextField(torrentCacheMaxMb, { torrentCacheMaxMb = it.filter(Char::isDigit) }, "Cache Max MB (64-32768)", keyboardType = KeyboardType.Number, modifier = Modifier.weight(1f))
                        TvTextField(torrentMaxConnections, { torrentMaxConnections = it.filter(Char::isDigit) }, "Max Connections (8-256)", keyboardType = KeyboardType.Number, modifier = Modifier.weight(1f))
                    }
                    TvSwitchRow(
                        title = "Enable BitTorrent DHT",
                        subtitle = if (privateRouting) "Disabled while Private Routing is active." else "Discover torrent swarm peers via DHT.",
                        checked = if (privateRouting) false else torrentDhtEnabled,
                        onToggle = { if (!privateRouting) torrentDhtEnabled = it },
                    )
                    TvSwitchRow(
                        title = "Enable Seeding",
                        subtitle = "Upload pieces to peers while cached up to ratio limit.",
                        checked = torrentSeedingEnabled,
                        onToggle = { torrentSeedingEnabled = it },
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        TvTextField(torrentMaxUploadKbps, { torrentMaxUploadKbps = it.filter(Char::isDigit) }, "Max Upload KB/s (0 = unlimited)", keyboardType = KeyboardType.Number, modifier = Modifier.weight(1f))
                        TvTextField(torrentSeedRatioLimit, { raw -> torrentSeedRatioLimit = raw.filter { it.isDigit() || it == '.' } }, "Seed Ratio Limit", keyboardType = KeyboardType.Decimal, modifier = Modifier.weight(1f))
                    }
                    TvTextField(torrentEngineUrl, { torrentEngineUrl = it }, "External Engine URL (optional override)")
                    val baseTorrent = cfg?.torrent ?: ExternalTorrentConfig()
                    val patchObj = baseTorrent.copy(
                        enabled = torrentEnabled,
                        engineUrl = torrentEngineUrl.trim(),
                        cacheMaxMb = torrentCacheMaxMb.toIntOrNull() ?: baseTorrent.cacheMaxMb,
                        maxConnections = torrentMaxConnections.toIntOrNull() ?: baseTorrent.maxConnections,
                        seedingEnabled = torrentSeedingEnabled,
                        maxUploadKbps = torrentMaxUploadKbps.toIntOrNull() ?: baseTorrent.maxUploadKbps,
                        seedRatioLimit = torrentSeedRatioLimit.toDoubleOrNull() ?: baseTorrent.seedRatioLimit,
                        dhtEnabled = torrentDhtEnabled,
                    ).clamped().toPatchJson()
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        TvFocusButton("Test Torrent", busy = testBusy, enabled = torrentEnabled || torrentEngineUrl.isNotBlank(), onClick = {
                            model.testExternalTarget("torrent", TV_TEST_KIND_TORRENT, config = buildTorrentTestConfig(torrentEngineUrl, enabled = torrentEnabled))
                        })
                        TvFocusButton("Save Torrent", primary = true, busy = busy, onClick = {
                            model.updateExternalConfig(JSONObject().put("torrent", patchObj), "BitTorrent settings saved")
                        })
                    }
                }
            }

            item {
                TvCardSection {
                    TvSectionHeader("Home Relay Handoff", "Hand off external saves directly to your always-on PearTube relay.")
                    TvSwitchRow("Enable Home Relay Handoff", checked = relayEnabled, onToggle = { relayEnabled = it })
                    TvTextField(relayUrl, { relayUrl = it }, "Relay URL (e.g. https://relay.example.com:8443)")
                    Text("With a URL set, this device also connects directly to that relay when both are at home.", color = TvDim, fontSize = 13.sp)
                    TvTextField(relayToken, { relayToken = it }, "Relay Owner Token (leave blank to keep existing)", secret = true)
                    val patchObj = ExternalHomeRelayConfig(
                        enabled = relayEnabled,
                        url = relayUrl,
                        hasApiToken = cfg?.homeRelay?.hasApiToken ?: false,
                    ).toPatchJson(apiToken = relayToken.takeIf { it.isNotBlank() })
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        TvFocusButton("Test Relay", busy = testBusy, onClick = {
                            model.testExternalTarget("homeRelay", TV_TEST_KIND_HOME_RELAY, config = buildHomeRelayTestConfig(relayUrl, relayToken))
                        })
                        TvFocusButton("Save Home Relay", primary = true, busy = busy, onClick = {
                            model.updateExternalConfig(JSONObject().put("homeRelay", patchObj), "Home Relay saved") { relayToken = "" }
                        })
                    }
                }
            }

            item {
                TvCardSection {
                    TvSectionHeader("Ranking & Transport Policy")
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        EXTERNAL_MAX_RESOLUTIONS.forEach { res ->
                            TvFilterChip(res, selected = maxRes == res, onClick = { maxRes = res })
                        }
                    }
                    TvSwitchRow("Prefer cached debrid releases", checked = preferCached, onToggle = { preferCached = it })
                    TvSwitchRow("Prefer HDR / Dolby Vision", checked = preferHdr, onToggle = { preferHdr = it })
                    TvSwitchRow("Exclude CAM / TS releases", checked = excludeCam, onToggle = { excludeCam = it })
                    TvSwitchRow(
                        title = "Allow external providers over clearnet when Private Routing is on",
                        subtitle = "Off keeps external HTTP indexers and debrid disabled under Private 2-hop mode.",
                        checked = allowClearnet,
                        onToggle = { allowClearnet = it },
                    )
                    TvFocusButton("Save Ranking & Policy", primary = true, busy = busy, onClick = {
                        val rankJson = ExternalRankingConfig(maxResolution = maxRes, preferCached = preferCached, preferHdr = preferHdr, excludeCam = excludeCam).toPatchJson()
                        model.updateExternalConfig(JSONObject().put("ranking", rankJson).put("allowExternalOverClearnet", allowClearnet))
                    })
                }
            }
        }
    }
}
