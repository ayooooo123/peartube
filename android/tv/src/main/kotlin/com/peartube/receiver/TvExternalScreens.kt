package com.peartube.receiver

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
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
import org.json.JSONArray
import org.json.JSONObject

private val USENET_BRIDGE_TYPES = listOf("nzbdav", "altmount", "sabnzbd")

internal const val TV_TEST_KIND_DEBRID = "debrid"
internal const val TV_TEST_KIND_INDEXER = "indexer"
internal const val TV_TEST_KIND_USENET = "usenet"
internal const val TV_TEST_KIND_TORRENT = "torrent"
internal const val TV_TEST_KIND_HOME_RELAY = "homeRelay"

internal fun buildDebridAddPatch(
    existing: List<ExternalDebridConfig>,
    type: DebridProviderType,
    name: String,
    apiKey: String,
    baseUrl: String,
): JSONObject {
    val newItem = ExternalDebridConfig(
        type = type.id,
        name = name.trim(),
        baseUrl = baseUrl.trim(),
    ).toPatchJson(apiKey = apiKey.trim())
    val arr = JSONArray(existing.map { it.toPatchJson() } + newItem)
    return JSONObject().put("debrid", arr)
}

internal fun buildIndexerAddPatch(
    existing: List<ExternalIndexerConfig>,
    type: IndexerProviderType,
    name: String,
    url: String,
    apiKey: String,
): JSONObject {
    val newItem = ExternalIndexerConfig(
        type = type.id,
        name = name.trim(),
        url = url.trim(),
    ).toPatchJson(apiKey = apiKey.trim().takeIf { it.isNotEmpty() })
    val arr = JSONArray(existing.map { it.toPatchJson() } + newItem)
    return JSONObject().put("indexers", arr)
}

internal fun buildNntpAddPatch(
    existing: List<ExternalUsenetServerConfig>,
    host: String,
    port: Int,
    tls: Boolean,
    username: String,
    password: String,
): JSONObject {
    val newSrv = ExternalUsenetServerConfig(
        host = host.trim(),
        port = port,
        tls = tls,
        username = username.trim(),
    ).toPatchJson(password = password.takeIf { it.isNotEmpty() })
    val updated = existing.map { it.toPatchJson() } + newSrv
    return JSONObject().put("usenet", JSONObject().put("servers", JSONArray(updated)))
}

internal fun buildDebridTestConfig(
    type: String,
    apiKey: String,
    baseUrl: String = "",
): JSONObject = JSONObject().apply {
    put("type", type.trim().lowercase())
    val cleanKey = apiKey.trim()
    if (cleanKey.isNotEmpty()) put("apiKey", cleanKey)
    val cleanBase = baseUrl.trim()
    if (cleanBase.isNotEmpty()) put("baseUrl", cleanBase)
}

internal fun buildIndexerTestConfig(
    type: String,
    url: String,
    apiKey: String = "",
): JSONObject = JSONObject().apply {
    put("type", type.trim().lowercase())
    val cleanUrl = url.trim().ifBlank { if (type.equals(IndexerProviderType.Nyaa.id, ignoreCase = true)) "https://nyaa.si" else "" }
    if (cleanUrl.isNotEmpty()) put("url", cleanUrl)
    val cleanKey = apiKey.trim()
    if (cleanKey.isNotEmpty()) put("apiKey", cleanKey)
}

internal fun buildTorrentTestConfig(engineUrl: String, enabled: Boolean = true): JSONObject = JSONObject().apply {
    put("enabled", enabled)
    val cleanUrl = engineUrl.trim()
    if (cleanUrl.isNotEmpty()) put("engineUrl", cleanUrl)
}

internal fun buildHomeRelayTestConfig(
    url: String,
    apiToken: String,
): JSONObject = JSONObject().apply {
    val cleanUrl = url.trim()
    if (cleanUrl.isNotEmpty()) put("url", cleanUrl)
    val cleanToken = apiToken.trim()
    if (cleanToken.isNotEmpty()) put("apiToken", cleanToken)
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

    TvModalOverlay(
        title = "Sources · ${target.displayTitle}",
        subtitle = "Pick a PearTube P2P copy or an external stream release.",
        onDismiss = model::closeSourcesPicker,
        maxWidth = 920.dp,
        headerAction = {
            TvFocusButton(
                label = "Refresh",
                busy = searchState.busy,
                onClick = model::refreshSourcesPicker,
            )
        },
    ) {
        if (searchState.busy) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(TvSurface)
                    .padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                CircularProgressIndicator(color = TvAccent, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                Text("Searching PearTube P2P & configured indexers…", color = TvInk, fontSize = 14.sp)
            }
        }

        searchState.error?.takeIf { it.isNotBlank() }?.let { err ->
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                TvBanner(text = err, isError = true)
                TvFocusButton("Open Provider Settings", onClick = {
                    model.openTabFromOverlay(TvTab.Providers)
                })
            }
        }

        LazyColumn(
            modifier = Modifier.weight(1f, fill = false).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (result != null && !result.peartube.isEmpty) {
                item {
                    Text("PearTube P2P", color = TvAccent, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                }
                items(result.peartube.library, key = { "lib_${it.key}" }) { entry ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(TvSurface)
                            .border(1.dp, TvLine, RoundedCornerShape(14.dp))
                            .padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(entry.title, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                "${if (entry.local) "In Library" else "Peer Channel"} · ${formatBytes(entry.size)}",
                                color = TvDim,
                                fontSize = 13.sp,
                            )
                        }
                        TvFocusButton("Play", primary = true, onClick = {
                            model.playPickerLibraryEntry(entry)
                        })
                    }
                }
                items(result.peartube.global, key = { "glob_${it.id}_${it.title}" }) { hit ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(TvSurface)
                            .border(1.dp, TvLine, RoundedCornerShape(14.dp))
                            .padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(hit.title, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text("Global Relay · ${formatBytes(hit.size)}", color = TvDim, fontSize = 13.sp)
                        }
                        TvFocusButton("Play P2P", primary = true, onClick = { model.playExternalGlobalHit(hit) })
                    }
                }
            }

            if (playable.isNotEmpty()) {
                item {
                    val counts = result?.counts
                    val summary = listOfNotNull(
                        counts?.p2pMagnets?.takeIf { it > 0 }?.let { "$it P2P magnet${if (it == 1) "" else "s"}" },
                        counts?.externalIndexers?.takeIf { it > 0 }?.let { "$it indexer" },
                    ).joinToString(" · ")
                    val headerText = if (summary.isNotBlank()) {
                        "Streams & Magnets (${playable.size}) · $summary"
                    } else {
                        "Streams & Magnets (${playable.size})"
                    }
                    Text(headerText, color = TvInk, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                }
                if (isGuest) {
                    item {
                        TvGuestChannelGate(
                            onLinkTv = {
                                model.closeSourcesPicker()
                                model.startLinkCandidate()
                            },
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
                        onSaveLocal = if (isGuest) null else {
                            { model.saveExternalCandidate(cand, target = "local") }
                        },
                        onSaveRelay = if (canSaveRelay) {
                            { model.saveExternalCandidate(cand, target = "relay") }
                        } else null,
                    )
                }
            } else if (!searchState.busy && result != null && result.peartube.isEmpty) {
                item {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(TvSurface)
                            .padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text("No playable releases found", color = TvInk, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                        Text(
                            "Embedded BitTorrent and PearTube's P2P magnet index work out of the box. Configure a Debrid provider, Indexer, or Usenet bridge in Providers for additional releases.",
                            color = TvDim,
                            fontSize = 13.sp,
                        )
                        TvFocusButton("Configure Providers", primary = true, onClick = {
                            model.openTabFromOverlay(TvTab.Providers)
                        })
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
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(TvSurface)
                                .border(1.dp, TvLine, RoundedCornerShape(12.dp))
                                .padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(cand.displayTitle, color = TvDim, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(cand.rejectedReason.ifBlank { "Filtered by ranking rules" }, color = TvWarn, fontSize = 12.sp)
                            }
                            TvFocusButton("Play Anyway", onClick = { model.playExternalCandidate(cand) })
                        }
                    }
                }
            }

            val errorLines = result?.errors.orEmpty().mapNotNull { err ->
                val msg = err.message.trim()
                if (msg.isEmpty()) null else "${err.indexer.ifBlank { "Indexer" }}: $msg"
            }
            val noticeLines = (errorLines + result?.warnings.orEmpty()).distinct()
            if (noticeLines.isNotEmpty()) {
                item {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("Indexer Notices", color = TvWarn, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                        noticeLines.forEach { line ->
                            Text(line, color = TvDim, fontSize = 12.sp)
                        }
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
) {
    val qualityTag = candidate.resolution.ifBlank { candidate.quality }.ifBlank {
        if (candidate.isP2pMagnet) "P2P" else "HD"
    }
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(TvCardElevated.copy(alpha = 0.84f))
            .border(1.dp, TvWhite.copy(alpha = 0.10f), RoundedCornerShape(14.dp))
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Stremio TV / Wholphin quality column
        Column(
            modifier = Modifier
                .width(74.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(if (candidate.cached) TvBrandSoft.copy(alpha = 0.90f) else TvSurface)
                .border(1.dp, if (candidate.cached) TvBrand.copy(alpha = 0.55f) else TvLine, RoundedCornerShape(10.dp))
                .padding(horizontal = 8.dp, vertical = 10.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(
                text = qualityTag,
                color = TvWhite,
                fontSize = 13.sp,
                fontWeight = FontWeight.ExtraBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = when {
                    candidate.cached -> "Cached"
                    candidate.isP2pMagnet -> "P2P"
                    candidate.kind == "nzb" -> "Usenet"
                    else -> "Stream"
                },
                color = if (candidate.cached) TvAccent else TvDim,
                fontSize = 10.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(
                candidate.displayTitle,
                color = TvInk,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (candidate.cached) {
                    val cachedList = candidate.cachedProviders.ifEmpty { candidate.cachedBy }
                    cachedList.firstOrNull()?.let { via ->
                        TvMediaChip(label = via, highlight = true)
                    }
                }
                candidate.badges.take(4).forEach { badge ->
                    TvMediaChip(label = badge)
                }
                candidate.fileIdx?.let { idx ->
                    TvMediaChip(label = "File #$idx")
                }
            }
            val displayIndexers = if (candidate.isP2pMagnet) {
                candidate.indexers.filterNot { it.equals("PearTube P2P", ignoreCase = true) }
            } else {
                candidate.indexers
            }
            val meta = listOfNotNull(
                candidate.sizeBytes.takeIf { it > 0L }?.let(::formatBytes),
                candidate.seeders.takeIf { it > 0 }?.let { "▲ $it seeders" },
                candidate.relays.takeIf { it > 0 }?.let { "$it relay${if (it == 1) "" else "s"}" },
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
        runCatching { reloadFocus.requestFocus() }
        providersListState.scrollToItem(0)
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        TvSectionHeader(
            title = "Providers & Sources",
            subtitle = "Debrid, Indexers, Usenet, Direct Torrent, Home Relay handoff, and Ranking.",
            trailing = {
                TvFocusButton(
                    label = "Reload",
                    busy = busy,
                    modifier = Modifier.focusRequester(reloadFocus),
                    onClick = model::loadExternalConfig,
                )
            },
        )
        LazyColumn(
            state = providersListState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            contentPadding = PaddingValues(top = 2.dp, bottom = 28.dp),
        ) {

        configErr?.let { err ->
            item { TvBanner(text = err, isError = true) }
        }

        testResult?.let { (target, outcome) ->
            item {
                TvBanner(
                    text = "[$target] ${outcome.detail}",
                    isError = !outcome.ok,
                )
            }
        }

        // Capabilities Summary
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
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(16.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(16.dp))
                    .padding(16.dp)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TvBadge(
                    text = if (caps?.ready == true || torrentReady) "External Streaming Ready" else "Needs Provider",
                    color = if (caps?.ready == true || torrentReady) TvAccent else TvWarn,
                    background = if (caps?.ready == true || torrentReady) TvAccentSoft else TvWarnSoft,
                )
                TvBadge("Debrid: ${caps?.debridCount ?: 0}", color = TvInfo, background = TvInfoSoft)
                TvBadge("Indexers: ${caps?.indexerCount ?: 0}", color = TvInfo, background = TvInfoSoft)
                TvBadge("Usenet: ${if (caps?.usenetReady == true) "Ready" else "Off"}", color = TvDim, background = TvSurface)
                TvBadge(
                    text = torrentBadgeText,
                    color = if (torrentReady) TvAccent else TvDim,
                    background = if (torrentReady) TvAccentSoft else TvSurface,
                )
                TvBadge(
                    text = "P2P Index: ${if (caps?.p2pMagnetIndex == true) "On" else "Off"}",
                    color = if (caps?.p2pMagnetIndex == true) TvBrand else TvDim,
                    background = if (caps?.p2pMagnetIndex == true) TvBrandSoft else TvSurface,
                )
                TvBadge("Home Relay: ${if (caps?.homeRelayConfigured == true) "Connected" else "Off"}", color = TvDim, background = TvSurface)
            }
        }

        // P2P Magnet Index (R2)
        item {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(18.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val effectiveShareIndex = if (privateRouting) false else shareMagnetIndex
                TvSectionHeader(
                    title = "P2P Magnet Index",
                    subtitle = if (privateRouting) {
                        "Paused automatically while Private Routing is active."
                    } else {
                        "Share normalized magnet links across PearTube's P2P search network."
                    },
                )
                TvSwitchRow(
                    title = "Share P2P magnet index",
                    checked = effectiveShareIndex,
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

        // Debrid Section
        item {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(18.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TvSectionHeader(
                    title = "Debrid Providers",
                    subtitle = "Instant cached streaming via Real-Debrid, TorBox, AllDebrid, Premiumize, Debrid-Link, or Torrin.",
                    trailing = {
                        TvFocusButton(if (showAddDebrid) "Cancel" else "Add Debrid", onClick = { showAddDebrid = !showAddDebrid })
                    },
                )
                val debrids = cfg?.debrid.orEmpty()
                debrids.forEach { d ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(TvSurface)
                            .border(1.dp, TvLine, RoundedCornerShape(12.dp))
                            .padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(d.displayName, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                            val sub = listOfNotNull(
                                DebridProviderType.labelFor(d.type),
                                d.apiKeyPreview.takeIf { it.isNotBlank() },
                                if (!d.enabled) "Disabled" else null,
                            ).joinToString(" · ")
                            Text(sub, color = TvDim, fontSize = 12.sp)
                        }
                        TvFocusButton("Test", busy = testBusy, onClick = {
                            model.testExternalTarget("debrid:${d.displayName}", "debrid", id = d.id)
                        })
                        TvFocusButton(if (d.enabled) "Disable" else "Enable", onClick = {
                            val updated = debrids.map { item ->
                                if (item.id == d.id) item.copy(enabled = !item.enabled).toPatchJson() else item.toPatchJson()
                            }
                            model.updateExternalConfig(JSONObject().put("debrid", JSONArray(updated)))
                        })
                        TvFocusButton("Remove", accent = TvDanger, onClick = {
                            val updated = debrids.filterNot { it.id == d.id }.map { it.toPatchJson() }
                            model.updateExternalConfig(JSONObject().put("debrid", JSONArray(updated)), "Removed ${d.displayName}")
                        })
                    }
                }
                if (showAddDebrid) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(TvSurface)
                            .padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            DebridProviderType.entries.forEach { t ->
                                TvFilterChip(t.label, selected = debridType == t, onClick = { debridType = t })
                            }
                        }
                        TvTextField(debridName, { debridName = it }, "Display name (optional)")
                        TvTextField(debridKey, { debridKey = it }, "API Key / Token", secret = true)
                        if (debridType == DebridProviderType.Torrin) {
                            TvTextField(debridBaseUrl, { debridBaseUrl = it }, "Torrin Base URL (http://...)")
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            TvFocusButton("Save Debrid Provider", primary = true, busy = busy, onClick = {
                                val patch = buildDebridAddPatch(
                                    existing = debrids,
                                    type = debridType,
                                    name = debridName,
                                    apiKey = debridKey,
                                    baseUrl = debridBaseUrl,
                                )
                                model.updateExternalConfig(patch, "Added ${debridType.label}") {
                                    debridName = ""
                                    debridKey = ""
                                    debridBaseUrl = ""
                                    showAddDebrid = false
                                }
                            })
                            TvFocusButton("Test", busy = testBusy, enabled = debridKey.isNotBlank(), onClick = {
                                model.testExternalTarget(
                                    targetKey = "debrid:new",
                                    kind = TV_TEST_KIND_DEBRID,
                                    config = buildDebridTestConfig(debridType.id, debridKey, debridBaseUrl),
                                )
                            })
                        }
                    }
                }
            }
        }

        // Indexers Section
        item {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(18.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TvSectionHeader(
                    title = "Indexers & Scrapers",
                    subtitle = "Stremio add-on manifests, Torznab, Newznab, Zilean, or Nyaa.",
                    trailing = {
                        TvFocusButton(if (showAddIndexer) "Cancel" else "Add Indexer", onClick = { showAddIndexer = !showAddIndexer })
                    },
                )
                val indexers = cfg?.indexers.orEmpty()
                indexers.forEach { idx ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(TvSurface)
                            .border(1.dp, TvLine, RoundedCornerShape(12.dp))
                            .padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(idx.displayName, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                            Text("${IndexerProviderType.labelFor(idx.type)} · ${idx.url}", color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        TvFocusButton("Test", busy = testBusy, onClick = {
                            model.testExternalTarget("indexer:${idx.displayName}", "indexer", id = idx.id)
                        })
                        TvFocusButton("Remove", accent = TvDanger, onClick = {
                            val updated = indexers.filterNot { it.id == idx.id }.map { it.toPatchJson() }
                            model.updateExternalConfig(JSONObject().put("indexers", JSONArray(updated)), "Removed ${idx.displayName}")
                        })
                    }
                }
                if (showAddIndexer) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(TvSurface)
                            .padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            IndexerProviderType.entries.forEach { t ->
                                TvFilterChip(t.label, selected = indexerType == t, onClick = { indexerType = t })
                            }
                        }
                        TvTextField(indexerName, { indexerName = it }, "Name (optional)")
                        TvTextField(indexerUrl, { indexerUrl = it }, indexerType.urlPlaceholder)
                        TvTextField(indexerKey, { indexerKey = it }, "API Key (if required)", secret = true)
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            val canTestIndexer = indexerType == IndexerProviderType.Nyaa || indexerUrl.isNotBlank()
                            TvFocusButton("Save Indexer", primary = true, busy = busy, onClick = {
                                val patch = buildIndexerAddPatch(
                                    existing = indexers,
                                    type = indexerType,
                                    name = indexerName,
                                    url = indexerUrl,
                                    apiKey = indexerKey,
                                )
                                model.updateExternalConfig(patch, "Added ${indexerType.label} indexer") {
                                    indexerName = ""
                                    indexerUrl = ""
                                    indexerKey = ""
                                    showAddIndexer = false
                                }
                            })
                            TvFocusButton("Test", busy = testBusy, enabled = canTestIndexer, onClick = {
                                model.testExternalTarget(
                                    targetKey = "indexer:new",
                                    kind = TV_TEST_KIND_INDEXER,
                                    config = buildIndexerTestConfig(indexerType.id, indexerUrl, indexerKey),
                                )
                            })
                        }
                    }
                }
            }
        }

        // Usenet (NNTP + HTTP Bridge)
        item {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(18.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TvSectionHeader(
                    title = "Usenet (NNTP & HTTP Bridge)",
                    subtitle = "Direct NNTP servers or an external NZBDav / AltMount / SABnzbd bridge.",
                    trailing = {
                        TvFocusButton(if (showAddNntp) "Cancel" else "Add NNTP Server", onClick = { showAddNntp = !showAddNntp })
                    },
                )
                val servers = cfg?.usenet?.servers.orEmpty()
                servers.forEach { srv ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(TvSurface)
                            .border(1.dp, TvLine, RoundedCornerShape(12.dp))
                            .padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(srv.displayName, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                            Text("${srv.host}:${srv.port} · ${if (srv.tls) "TLS" else "Plain"} · ${srv.connections} conns", color = TvDim, fontSize = 12.sp)
                        }
                        TvFocusButton("Test", busy = testBusy, onClick = {
                            model.testExternalTarget("nntp:${srv.displayName}", TV_TEST_KIND_USENET, id = srv.id)
                        })
                        TvFocusButton("Remove", accent = TvDanger, onClick = {
                            val updated = servers.filterNot { it.id == srv.id }.map { it.toPatchJson() }
                            model.updateExternalConfig(JSONObject().put("usenet", JSONObject().put("servers", JSONArray(updated))))
                        })
                    }
                }
                if (showAddNntp) {
                    Column(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(TvSurface).padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        TvTextField(nntpHost, { nntpHost = it }, "NNTP Host (e.g. news.provider.com)")
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            TvTextField(nntpPort, { nntpPort = it }, "Port (563)", keyboardType = KeyboardType.Number, modifier = Modifier.width(150.dp))
                            TvSwitchRow("TLS", checked = nntpTls, onToggle = { nntpTls = it }, modifier = Modifier.weight(1f))
                        }
                        TvTextField(nntpUser, { nntpUser = it }, "Username")
                        TvTextField(nntpPass, { nntpPass = it }, "Password", secret = true)
                        TvFocusButton("Save NNTP Server", primary = true, busy = busy, onClick = {
                            val resolvedPort = nntpPort.toIntOrNull() ?: if (nntpTls) 563 else 119
                            val patch = buildNntpAddPatch(
                                existing = servers,
                                host = nntpHost,
                                port = resolvedPort,
                                tls = nntpTls,
                                username = nntpUser,
                                password = nntpPass,
                            )
                            model.updateExternalConfig(patch, "Added NNTP server") {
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
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    val patchObj = ExternalUsenetBridgeConfig(
                        enabled = bridgeEnabled,
                        type = bridgeType,
                        url = bridgeUrl,
                        hasApiKey = cfg?.usenet?.bridge?.hasApiKey ?: false,
                    ).toPatchJson(apiKey = bridgeKey.takeIf { it.isNotBlank() })
                    TvFocusButton("Save Usenet Bridge", primary = true, busy = busy, onClick = {
                        model.updateExternalConfig(
                            JSONObject().put("usenet", JSONObject().put("bridge", patchObj)),
                            "Usenet bridge saved",
                        ) {
                            bridgeKey = ""
                        }
                    })
                }
            }
        }

        // Embedded BitTorrent Engine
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
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(18.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TvSectionHeader("Embedded BitTorrent Engine", statusSub)
                TvSwitchRow("Enable Embedded BitTorrent", checked = torrentEnabled, onToggle = { torrentEnabled = it })
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    TvTextField(
                        value = torrentCacheMaxMb,
                        onValueChange = { torrentCacheMaxMb = it.filter(Char::isDigit) },
                        placeholder = "Cache Max MB (64-32768)",
                        keyboardType = KeyboardType.Number,
                        modifier = Modifier.weight(1f),
                    )
                    TvTextField(
                        value = torrentMaxConnections,
                        onValueChange = { torrentMaxConnections = it.filter(Char::isDigit) },
                        placeholder = "Max Connections (8-256)",
                        keyboardType = KeyboardType.Number,
                        modifier = Modifier.weight(1f),
                    )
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
                    TvTextField(
                        value = torrentMaxUploadKbps,
                        onValueChange = { torrentMaxUploadKbps = it.filter(Char::isDigit) },
                        placeholder = "Max Upload KB/s (0 = unlimited)",
                        keyboardType = KeyboardType.Number,
                        modifier = Modifier.weight(1f),
                    )
                    TvTextField(
                        value = torrentSeedRatioLimit,
                        onValueChange = { raw -> torrentSeedRatioLimit = raw.filter { it.isDigit() || it == '.' } },
                        placeholder = "Seed Ratio Limit",
                        keyboardType = KeyboardType.Decimal,
                        modifier = Modifier.weight(1f),
                    )
                }
                TvTextField(torrentEngineUrl, { torrentEngineUrl = it }, "External Engine URL (optional override)")
                val baseTorrent = cfg?.torrent ?: ExternalTorrentConfig()
                val nextTorrent = baseTorrent.copy(
                    enabled = torrentEnabled,
                    engineUrl = torrentEngineUrl.trim(),
                    cacheMaxMb = torrentCacheMaxMb.toIntOrNull() ?: baseTorrent.cacheMaxMb,
                    maxConnections = torrentMaxConnections.toIntOrNull() ?: baseTorrent.maxConnections,
                    seedingEnabled = torrentSeedingEnabled,
                    maxUploadKbps = torrentMaxUploadKbps.toIntOrNull() ?: baseTorrent.maxUploadKbps,
                    seedRatioLimit = torrentSeedRatioLimit.toDoubleOrNull() ?: baseTorrent.seedRatioLimit,
                    dhtEnabled = torrentDhtEnabled,
                ).clamped()
                val patchObj = nextTorrent.toPatchJson()
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    TvFocusButton("Test Torrent", busy = testBusy, enabled = torrentEnabled || torrentEngineUrl.isNotBlank(), onClick = {
                        model.testExternalTarget(
                            "torrent",
                            TV_TEST_KIND_TORRENT,
                            config = buildTorrentTestConfig(torrentEngineUrl, enabled = torrentEnabled),
                        )
                    })
                    TvFocusButton("Save Torrent", primary = true, busy = busy, onClick = {
                        model.updateExternalConfig(JSONObject().put("torrent", patchObj), "BitTorrent settings saved")
                    })
                }
            }
        }

        // Home Relay Handoff
        item {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(18.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TvSectionHeader("Home Relay Handoff", "Hand off external saves directly to your always-on PearTube relay.")
                TvSwitchRow("Enable Home Relay Handoff", checked = relayEnabled, onToggle = { relayEnabled = it })
                TvTextField(relayUrl, { relayUrl = it }, "Relay URL (e.g. https://relay.example.com:8443)")
                TvTextField(relayToken, { relayToken = it }, "Relay Owner Token (leave blank to keep existing)", secret = true)
                val patchObj = ExternalHomeRelayConfig(
                    enabled = relayEnabled,
                    url = relayUrl,
                    hasApiToken = cfg?.homeRelay?.hasApiToken ?: false,
                ).toPatchJson(apiToken = relayToken.takeIf { it.isNotBlank() })
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    TvFocusButton("Test Relay", busy = testBusy, onClick = {
                        model.testExternalTarget(
                            targetKey = "homeRelay",
                            kind = TV_TEST_KIND_HOME_RELAY,
                            config = buildHomeRelayTestConfig(relayUrl, relayToken),
                        )
                    })
                    TvFocusButton("Save Home Relay", primary = true, busy = busy, onClick = {
                        model.updateExternalConfig(JSONObject().put("homeRelay", patchObj), "Home Relay saved") {
                            relayToken = ""
                        }
                    })
                }
            }
        }

        // Ranking & Clearnet
        item {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(TvCard)
                    .border(1.dp, TvLine, RoundedCornerShape(18.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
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
                    val rankJson = ExternalRankingConfig(
                        maxResolution = maxRes,
                        preferCached = preferCached,
                        preferHdr = preferHdr,
                        excludeCam = excludeCam,
                    ).toPatchJson()
                    model.updateExternalConfig(
                        JSONObject()
                            .put("ranking", rankJson)
                            .put("allowExternalOverClearnet", allowClearnet),
                    )
                })
            }
        }
        }
    }
}
