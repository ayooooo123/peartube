package com.peartube.app.ui

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.progressSemantics
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.Diagnostics
import com.peartube.app.LoopbackApi
import com.peartube.app.MainActivity
import com.peartube.app.PodcastImportFormat
import com.peartube.app.RelayPeerSettings
import com.peartube.app.ShareImportMode
import com.peartube.app.StorageDirUsage
import com.peartube.app.UnlistedFile
import com.peartube.app.appBuildProvenance
import com.peartube.app.clampCacheMaxGb
import com.peartube.app.findFragmentActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

private enum class SettingsWorkspace(val label: String, val hint: String, val icon: ImageVector) {
    Playback("Playback", "Bottom bar and MIDI sound", MusicNoteIcon),
    Media("Storage", "Saved media and cache", DownloadIcon),
    Streaming("Sources", "Where PearTube looks for things", SearchIcon),
    Account("Sharing", "Your devices and your library", TvIcon),
    Network("Relays", "Advanced. Routing and privacy", SettingsIcon),
    Support("About & support", "Build details and diagnostics", InfoIcon),
}

@Composable
private fun SettingsSection(
    section: SettingsWorkspace,
    expanded: Boolean,
    onToggle: () -> Unit,
    content: @Composable () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth()
            .semantics { stateDescription = if (expanded) "Expanded" else "Collapsed" }
            .clickable(role = Role.Button, onClick = onToggle)
            .heightIn(min = 60.dp)
            .padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(section.icon, null, tint = Ink, modifier = Modifier.size(20.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(section.label, color = Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold)
            Text(section.hint, color = Dim, fontSize = 13.sp)
        }
        Icon(if (expanded) ChevronUpIcon else MinimizeIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
    }
    if (expanded) {
        Column(Modifier.fillMaxWidth().padding(bottom = 14.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
            content()
        }
    }
    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
}

private enum class SettingsTray {
    ChannelKeys,
    Soulseek,
    MetaSources,
    RelaysBootstrap,
    RelayMode,
}

private const val MEDIA_GB = 1_000_000_000L

private fun mediaSize(bytes: Long): String = when {
    bytes >= MEDIA_GB -> "%.1f GB".format(Locale.ROOT, bytes.toDouble() / MEDIA_GB)
    bytes >= 1_000_000L -> "%.1f MB".format(Locale.ROOT, bytes / 1_000_000.0)
    bytes >= 1_000L -> "${(bytes + 500) / 1_000} KB"
    else -> "${bytes.coerceAtLeast(0L)} B"
}

/** Read only: what each file is, and Play to find out more. Nothing here deletes. */
@Composable
private fun UnlistedFiles(files: List<UnlistedFile>, onPlay: (String) -> Unit) {
    if (files.isEmpty()) return
    Text("FILES NOT IN A LOADED CHANNEL", color = Dim, fontSize = 10.5.sp, fontFamily = FontFamily.Monospace)
    for (file in files) {
        val link = file.link
        val name = file.title ?: if (link == null) "Private file" else "Unknown file"
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(name, color = Ink, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(unlistedFileDetail(file), color = Dim, fontSize = 12.sp, style = TabularNumStyle)
            }
            if (link != null) {
                TextButton(
                    onClick = { onPlay(link) },
                    modifier = Modifier.semantics { contentDescription = "Play $name, ${mediaSize(file.size)}" },
                ) { Text("Play", color = Ink) }
            }
        }
    }
}

private fun unlistedFileDetail(file: UnlistedFile): String {
    val size = if (file.localBytes < file.size) {
        "${mediaSize(file.localBytes)} of ${mediaSize(file.size)}"
    } else {
        mediaSize(file.size)
    }
    if (file.lastUsedAt <= 0L) return size
    val day = java.text.DateFormat.getDateInstance(java.text.DateFormat.MEDIUM).format(java.util.Date(file.lastUsedAt))
    return "$size · last used $day"
}

@Composable
private fun StorageFolders(label: String, folders: List<StorageDirUsage>) {
    if (folders.none { it.bytes > 0 }) return
    Text(label, color = Dim, fontSize = 10.5.sp, fontFamily = FontFamily.Monospace)
    for (folder in folders) {
        if (folder.bytes <= 0) continue
        Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                folder.name,
                modifier = Modifier.weight(1f),
                color = Ink,
                fontSize = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(mediaSize(folder.bytes), color = Ink, fontSize = 12.sp, style = TabularNumStyle)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen(model: AppModel) {
    val settings by model.settings.collectAsState()
    val status by model.status.collectAsState()
    val shareImportMode by model.shareImportMode.collectAsState()
    val podcastImportFormat by model.podcastImportFormat.collectAsState()

    val workspaceName by model.settingsWorkspaceName.collectAsState()
    val workspace = remember(workspaceName) {
        SettingsWorkspace.entries.firstOrNull { it.name == workspaceName } ?: SettingsWorkspace.Streaming
    }
    var expanded by rememberSaveable(workspace) { mutableStateOf(listOf(workspace)) }
    val scroll = rememberScrollState()
    var activeTray by remember { mutableStateOf<SettingsTray?>(null) }

    var sources by rememberSaveable { mutableStateOf(settings.sources.joinToString("\n") { it.key }) }
    var relays by rememberSaveable { mutableStateOf(settings.relayThrough.joinToString(", ")) }
    var bootstrap by rememberSaveable { mutableStateOf(settings.bootstrap.joinToString(", ")) }
    var lan by rememberSaveable { mutableStateOf(settings.lanDiscovery) }
    var privateRouting by rememberSaveable { mutableStateOf(settings.privateRouting) }
    var cacheMaxGb by rememberSaveable { mutableStateOf(clampCacheMaxGb(settings.cacheMaxGb)) }
    var problem by remember { mutableStateOf<String?>(null) }

    var relayDraft by remember { mutableStateOf(RelayPeerSettings()) }
    var relayBusy by remember { mutableStateOf(false) }
    var relayMessage by remember { mutableStateOf<String?>(null) }
    val relayScope = rememberCoroutineScope()
    val apiBase = status?.apiUrl?.trim().orEmpty()

    val showingNetwork = SettingsWorkspace.Network in expanded
    LaunchedEffect(activeTray, showingNetwork, apiBase) {
        if ((activeTray != SettingsTray.RelayMode && !showingNetwork) || apiBase.isEmpty()) return@LaunchedEffect
        relayBusy = true
        LoopbackApi { apiBase }.getRelaySettings()
            .onSuccess { relayDraft = it }
            .onFailure { if (activeTray == SettingsTray.RelayMode) relayMessage = it.message }
        relayBusy = false
    }

    val bankSelected by model.soundFontSelected.collectAsState()
    val bankBusy by model.soundFontBusy.collectAsState()
    val bankError by model.soundFontError.collectAsState()
    val storageBreakdown by model.storageBreakdown.collectAsState()
    val storageBreakdownBusy by model.storageBreakdownBusy.collectAsState()
    val storageBreakdownError by model.storageBreakdownError.collectAsState()
    val pinnedItems by model.pinnedItems.collectAsState()
    val stagedCopies by model.stagedCopies.collectAsState()
    val identity by model.identity.collectAsState()
    val revokingWriterKey by model.revokingWriterKey.collectAsState()
    val linkedDeviceError by model.linkedDeviceError.collectAsState()
    val accountSync by model.accountSyncStatus.collectAsState()
    val pairBusy by model.pairBusy.collectAsState()
    val vault by model.vaultStatus.collectAsState()
    val vaultBusy by model.vaultBusy.collectAsState()
    val vaultError by model.vaultError.collectAsState()
    val soulseek by model.soulseekSettings.collectAsState()
    val soulseekBusy by model.soulseekBusy.collectAsState()
    val soulseekError by model.soulseekError.collectAsState()
    val soulseekMessage by model.soulseekMessage.collectAsState()
    val metaState by model.metaSourcesState.collectAsState()
    val metaBusy by model.metaBusy.collectAsState()
    val metaError by model.metaError.collectAsState()
    val metaMessage by model.metaMessage.collectAsState()
    var metaInput by rememberSaveable { mutableStateOf("") }
    val plugins by model.plugins.collectAsState()
    var slskUser by rememberSaveable { mutableStateOf(soulseek.username) }
    var slskPass by rememberSaveable { mutableStateOf("") }
    var slskShare by rememberSaveable { mutableStateOf(soulseek.sharePublicMusic) }
    var slskInitialized by remember { mutableStateOf(false) }

    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    LaunchedEffect(Unit) {
        model.refreshSoulseekSettings()
        model.refreshMetaSources()
        model.loadExternalConfig()
    }
    LaunchedEffect(soulseek) {
        if (!slskInitialized || (slskUser.isEmpty() && soulseek.username.isNotEmpty())) {
            slskUser = soulseek.username
            slskShare = soulseek.sharePublicMusic
            slskInitialized = true
        }
    }
    val slskPlugin = remember(plugins) { plugins.firstOrNull { it.name.equals("soulseek", ignoreCase = true) } }
    val pickBank = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        uri?.let(model::importSoundFont)
    }

    val savedSourcesText = remember(settings.sources) { settings.sources.joinToString("\n") { it.key } }
    val savedRelaysText = remember(settings.relayThrough) { settings.relayThrough.joinToString(", ") }
    val savedBootstrapText = remember(settings.bootstrap) { settings.bootstrap.joinToString(", ") }
    val hasPendingNodeChanges = sources.trim() != savedSourcesText.trim() ||
        relays.trim() != savedRelaysText.trim() ||
        bootstrap.trim() != savedBootstrapText.trim() ||
        lan != settings.lanDiscovery ||
        privateRouting != settings.privateRouting

    fun saveSettings(clearLegacyTracker: Boolean = false) {
        scope.launch {
            problem = try {
                val currentMetaSources = if (metaState.sources.isNotEmpty()) {
                    metaState.sources.map { it.key }.filter { it.isNotBlank() }
                } else {
                    settings.metaSources
                }
                val currentP2pOnly = metaState.p2pOnlyMetadata
                val currentSeedFull = metaState.seedFullMetadata
                val raw = JSONObject()
                    .put("tracker", if (clearLegacyTracker) "" else settings.tracker)
                    .put("sources", sources)
                    .put("relayThrough", relays)
                    .put("bootstrap", bootstrap)
                    .put("lanDiscovery", lan)
                    .put("privateRouting", privateRouting)
                    .put("cacheMaxGb", cacheMaxGb)
                    .put("metaSources", JSONArray(currentMetaSources))
                    .put("p2pOnlyMetadata", currentP2pOnly)
                    .put("seedFullMetadata", currentSeedFull)
                val normalized = model.worker.normalizeSettings(raw, requireChannel = false)
                val merged = normalized.copy(
                    metaSources = if (normalized.metaSources.isNotEmpty()) normalized.metaSources else currentMetaSources,
                    p2pOnlyMetadata = normalized.p2pOnlyMetadata || currentP2pOnly,
                    seedFullMetadata = normalized.seedFullMetadata || currentSeedFull,
                )
                model.save(merged)
                sources = merged.sources.joinToString("\n") { it.key }
                relays = merged.relayThrough.joinToString(", ")
                bootstrap = merged.bootstrap.joinToString(", ")
                lan = merged.lanDiscovery
                privateRouting = merged.privateRouting
                null
            } catch (e: Exception) {
                e.message
            }
        }
    }

    val peers = status?.routes?.totalPeers ?: status?.let { it.peers + it.lanPeers } ?: 0L

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 6.dp, end = 20.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                CinemaIcon(ChevronLeftIcon, "Back", Ink) { model.popScreen() }
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(CardBg)
                        .tactilePress {
                            expanded = listOf(if (peers > 0L) SettingsWorkspace.Network else SettingsWorkspace.Playback)
                            scope.launch { scroll.scrollTo(0) }
                        }
                        .padding(horizontal = 11.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(if (peers > 0L) Accent else BrandHover),
                    )
                    Text(
                        text = if (peers > 0L) "$peers PEERS" else "BAR · ${NavbarLabState.style.shortLabel.uppercase(Locale.ROOT)}",
                        color = Ink,
                        fontSize = 10.5.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold,
                        style = TabularNumStyle,
                    )
                }
            }

            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(scroll)
                    .padding(horizontal = 20.dp)
                    .padding(top = 6.dp, bottom = if (hasPendingNodeChanges) 96.dp else 36.dp),
            ) {
                Text(
                    text = "Settings",
                    fontSize = 28.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.6).sp,
                    color = Ink,
                    modifier = Modifier.padding(bottom = 4.dp),
                )
                problem?.let { err ->
                    Text(
                        text = err,
                        color = Danger,
                        fontSize = 13.sp,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(Danger.copy(alpha = 0.14f))
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                    )
                }

                for (currentTab in SettingsWorkspace.entries) {
                    val open = currentTab in expanded
                    SettingsSection(currentTab, open, onToggle = {
                        expanded = if (open) expanded - currentTab else expanded + currentTab
                    }) {
                        when (currentTab) {
                            SettingsWorkspace.Streaming -> {
                                SourceSettings(model, onAdded = {
                                    if (SettingsWorkspace.Account !in expanded) expanded = expanded + SettingsWorkspace.Account
                                }) {
                                    val connectedUser = slskPlugin?.user?.takeIf { it.isNotBlank() } ?: soulseek.username
                                    val isSlskConnected = (slskPlugin?.connected == true || soulseek.isConfigured) && connectedUser.isNotBlank()
                                    Column(Modifier.fillMaxWidth().cardSurface(CardShape)) {
                                        GroupedTrayRow(
                                            title = "Channel Keys",
                                            subtitle = if (settings.sources.isNotEmpty()) "${settings.sources.size} followed" else "Followed channel links",
                                            statusDot = if (settings.sources.isNotEmpty()) Accent else Line,
                                            onClick = { activeTray = SettingsTray.ChannelKeys },
                                        )
                                        HorizontalDivider(Modifier.padding(horizontal = 16.dp), thickness = 0.5.dp, color = ListDivider)
                                        GroupedTrayRow(
                                            title = "Soulseek Network",
                                            subtitle = if (isSlskConnected) "Connected as $connectedUser" else "Offline · Tap to sign in",
                                            statusDot = if (isSlskConnected) Accent else Line,
                                            onClick = { activeTray = SettingsTray.Soulseek },
                                        )
                                    }
                                    soulseekError?.let { Text(it, color = Danger, fontSize = 12.5.sp) }
                                    soulseekMessage?.let { Text(it, color = Accent, fontSize = 12.5.sp) }
                                    ExternalStreamingSettingsSection(model = model)
                                }
                            }

                            SettingsWorkspace.Account -> {
                                Column(Modifier.padding(start = 32.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    if (identity == null) Text("Device list unavailable", color = Dim, fontSize = 13.sp)
                                    QuietActionButton(
                                        text = if (pairBusy) "Preparing…" else "Link a device",
                                        icon = AddIcon,
                                        enabled = !pairBusy,
                                        onClick = { model.startAddDevice() },
                                    )
                                }
                                // 01 · VAULT SECURITY PLATE (Mullvad / Opal architectural plate)
                                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    val vaultAccent = when {
                                        !vault.configured -> Line
                                        vault.locked -> Warn
                                        else -> Accent
                                    }
                                    val vaultTitle = when {
                                        !vault.configured -> "VAULT OFF"
                                        vault.locked -> "VAULT LOCKED"
                                        else -> "VAULT ARMED"
                                    }
                                    val vaultSub = when {
                                        !vault.configured -> "KEYS NOT PROTECTED BY HARDWARE LOCK"
                                        vault.locked -> "SECRET KEYS WIPED · BACKGROUND PLAY CONTINUES"
                                        else -> "ANDROID KEYSTORE · HARDWARE-BACKED"
                                    }
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .cardSurface(CardShape)
                                            .drawBehind {
                                                drawRect(vaultAccent, Offset.Zero, Size(size.width, 2.5.dp.toPx()))
                                            }
                                            .padding(16.dp),
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .size(40.dp)
                                                    .clip(RoundedCornerShape(11.dp))
                                                    .background(vaultAccent.copy(alpha = 0.16f)),
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Icon(
                                                    imageVector = if (vault.configured && !vault.locked) LockOpenIcon else LockIcon,
                                                    contentDescription = null,
                                                    tint = if (!vault.configured) Dim else vaultAccent,
                                                    modifier = Modifier.size(20.dp),
                                                )
                                            }
                                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                Text(
                                                    text = vaultTitle,
                                                    color = Ink,
                                                    fontSize = 18.sp,
                                                    fontWeight = FontWeight.Bold,
                                                    letterSpacing = (-0.3).sp,
                                                )
                                                Text(
                                                    text = vaultSub,
                                                    color = if (!vault.configured) Dim else vaultAccent,
                                                    fontSize = 10.5.sp,
                                                    fontFamily = FontFamily.Monospace,
                                                    fontWeight = FontWeight.SemiBold,
                                                )
                                            }
                                        }
                                        if (vault.configured && vault.pendingCount > 0) {
                                            Text(
                                                text = "${vault.pendingCount} sealed update${if (vault.pendingCount == 1) "" else "s"} queued while locked.",
                                                color = Dim,
                                                fontSize = 12.sp,
                                            )
                                        }
                                        vaultError?.let { Text(it, color = Danger, fontSize = 12.5.sp) }
                                        val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()
                                        when {
                                            !vault.configured || (!vault.locked && !model.vaultKeychain.hasStoredKey()) -> {
                                                HeroPrimaryButton(
                                                    text = if (vaultBusy) "Protecting…" else "Protect with Biometrics / PIN",
                                                    icon = LockIcon,
                                                    enabled = !vaultBusy && activity != null,
                                                    shape = PillShape,
                                                    onClick = { activity?.let(model::enableBiometricVault) },
                                                    modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
                                                )
                                            }
                                            vault.locked -> {
                                                PrimaryBrandButton(
                                                    text = if (vaultBusy) "Unlocking…" else "Unlock Vault",
                                                    icon = LockOpenIcon,
                                                    enabled = !vaultBusy && activity != null,
                                                    onClick = { activity?.let(model::unlockVaultWithBiometrics) },
                                                    modifier = Modifier.fillMaxWidth(),
                                                )
                                            }
                                            else -> {
                                                QuietActionButton(
                                                    text = if (vaultBusy) "Locking…" else "Lock Vault Now",
                                                    icon = LockIcon,
                                                    enabled = !vaultBusy,
                                                    containerColor = CardBg,
                                                    onClick = model::lockVaultNow,
                                                    modifier = Modifier.fillMaxWidth(),
                                                )
                                            }
                                        }
                                    }
                                }

                                // 02 · LINKED DEVICES (Tailscale-style Hairline Mesh Roster)
                                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    val syncStatus = when {
                                        vault.configured && vault.locked -> "LOCKED"
                                        accountSync.open -> "${accountSync.recordCount} REC"
                                        else -> "LOCAL"
                                    }
                                    EngravedSectionHeader(
                                        index = "02",
                                        title = "Linked Devices",
                                        statusText = syncStatus,
                                        statusColor = if (accountSync.open && !vault.locked) Accent else Dim,
                                    )
                                    var renameTarget by remember { mutableStateOf<Pair<String, String>?>(null) }
                                    var renameDraft by remember { mutableStateOf("") }
                                    val linkedWriters = remember(identity?.writers) {
                                        val byKey = LinkedHashMap<String, com.peartube.app.WriterInfo>()
                                        identity?.writers.orEmpty().forEach { w ->
                                            val k = w.key.lowercase(Locale.ROOT)
                                            val existing = byKey[k]
                                            if (existing == null) {
                                                byKey[k] = w
                                            } else {
                                                val bestAlias = when {
                                                    existing.alias.isNotBlank() && !existing.alias.equals("primary", ignoreCase = true) -> existing.alias
                                                    w.alias.isNotBlank() -> w.alias
                                                    else -> existing.alias
                                                }
                                                byKey[k] = existing.copy(
                                                    alias = bestAlias,
                                                    role = if (w.role.equals("owner", ignoreCase = true)) w.role else existing.role,
                                                    selfDevice = existing.selfDevice || w.selfDevice,
                                                )
                                            }
                                        }
                                        byKey.values.toList()
                                    }
                                    val ownerCount = remember(linkedWriters) {
                                        linkedWriters.count { it.role.equals("owner", ignoreCase = true) }
                                    }
                                    val hasAccountAdmin = identity?.role.equals("owner", ignoreCase = true) ||
                                        (vault.configured && !vault.locked)
                                    Column(verticalArrangement = Arrangement.spacedBy(0.dp)) {
                                        linkedWriters.forEachIndexed { idx, writer ->
                                            if (idx > 0) HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                                            val customAlias = writer.alias.takeIf { it.isNotBlank() && !it.equals("primary", ignoreCase = true) }
                                            val label = customAlias ?: if (writer.selfDevice) "This device" else "Device ${writer.key.take(6)}"
                                            val canRemove = !writer.selfDevice && (!writer.role.equals("owner", ignoreCase = true) || ownerCount > 1 || hasAccountAdmin)
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(vertical = 10.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                            ) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(6.dp)
                                                        .clip(CircleShape)
                                                        .background(if (writer.selfDevice) Accent else BrandHover),
                                                )
                                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                    Text(label, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    Text(
                                                        text = if (writer.selfDevice) {
                                                            "THIS DEVICE · ${writer.role.uppercase(Locale.ROOT).ifBlank { "OWNER" }}"
                                                        } else {
                                                            "${writer.role.uppercase(Locale.ROOT).ifBlank { "WRITER" }} · ${writer.key.take(6).uppercase(Locale.ROOT)}"
                                                        },
                                                        color = Dim,
                                                        fontSize = 10.5.sp,
                                                        fontFamily = FontFamily.Monospace,
                                                    )
                                                }
                                                Box(
                                                    modifier = Modifier
                                                        .clip(PillShape)
                                                        .background(CardBg)
                                                        .tactilePress {
                                                            renameTarget = writer.key to label
                                                            renameDraft = customAlias.orEmpty()
                                                        }
                                                        .padding(horizontal = 10.dp, vertical = 6.dp),
                                                ) {
                                                    Text("Rename", color = Dim, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, maxLines = 1, softWrap = false)
                                                }
                                                if (canRemove) {
                                                    val isRevoking = revokingWriterKey == writer.key
                                                    Box(
                                                        modifier = Modifier
                                                            .clip(PillShape)
                                                            .background(Danger.copy(alpha = if (isRevoking) 0.08f else 0.14f))
                                                            .tactilePress(enabled = revokingWriterKey == null) {
                                                                model.revokeLinkedWriter(writer.key)
                                                            }
                                                            .padding(horizontal = 10.dp, vertical = 6.dp),
                                                    ) {
                                                        Text(
                                                            text = if (isRevoking) "Removing…" else "Remove",
                                                            color = Danger,
                                                            fontSize = 11.5.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                            maxLines = 1,
                                                            softWrap = false,
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    linkedDeviceError?.let {
                                        Text(it, color = Danger, fontSize = 12.5.sp)
                                    }
                                    renameTarget?.let { (targetKey, currentLabel) ->
                                        AlertDialog(
                                            onDismissRequest = { renameTarget = null },
                                            containerColor = CardElevated,
                                            title = { Text("Rename device", color = Ink) },
                                            text = {
                                                OutlinedTextField(
                                                    value = renameDraft,
                                                    onValueChange = { renameDraft = it },
                                                    singleLine = true,
                                                    placeholder = { Text(currentLabel, color = Dim) },
                                                    colors = fieldColors(),
                                                    modifier = Modifier.fillMaxWidth(),
                                                )
                                            },
                                            confirmButton = {
                                                TextButton(
                                                    enabled = renameDraft.trim().isNotEmpty(),
                                                    onClick = {
                                                        model.renameLinkedWriter(targetKey, renameDraft.trim())
                                                        renameTarget = null
                                                    },
                                                ) { Text("Save", color = Accent) }
                                            },
                                            dismissButton = {
                                                TextButton(onClick = { renameTarget = null }) { Text("Cancel", color = Dim) }
                                            },
                                        )
                                    }
                                    PrimaryBrandButton(
                                        text = "Link a TV",
                                        icon = QrCodeScannerIcon,
                                        enabled = !pairBusy,
                                        onClick = { model.openLinkTvSheet() },
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                    QuietActionButton(
                                        text = "Join Device",
                                        icon = QrCodeScannerIcon,
                                        enabled = !pairBusy,
                                        onClick = { model.openLinkDeviceSheet() },
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }

                                Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                                    EngravedSectionHeader(index = "03", title = "Smart Sharing")
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Text("Shared links", color = Ink, fontSize = 13.5.sp, fontWeight = FontWeight.Medium)
                                        GlidingSegmentedRail(
                                            labels = ShareImportMode.entries.map { it.label },
                                            selectedIndex = ShareImportMode.entries.indexOf(shareImportMode).coerceAtLeast(0),
                                            onSelect = { model.setShareImportMode(ShareImportMode.entries[it]) },
                                            subtle = true,
                                        )
                                    }
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Text("Podcasts & long talks", color = Ink, fontSize = 13.5.sp, fontWeight = FontWeight.Medium)
                                        GlidingSegmentedRail(
                                            labels = PodcastImportFormat.entries.map { it.label },
                                            selectedIndex = PodcastImportFormat.entries.indexOf(podcastImportFormat).coerceAtLeast(0),
                                            onSelect = { model.setPodcastImportFormat(PodcastImportFormat.entries[it]) },
                                            subtle = true,
                                        )
                                    }
                                }
                            }

                            SettingsWorkspace.Network -> {
                                QuietActionButton(
                                    text = "Add a relay",
                                    icon = AddIcon,
                                    onClick = { activeTray = SettingsTray.RelaysBootstrap },
                                    modifier = Modifier.padding(start = 32.dp),
                                )
                                // 01 · MULLVAD / WARP DIRECT-CONTROL ROUTING MATRIX
                                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    EngravedSectionHeader(
                                        index = "01",
                                        title = "Routing & Privacy",
                                        statusText = if (privateRouting) "2-HOP ARMED" else "DIRECT DHT",
                                        statusColor = if (privateRouting) Warn else Accent,
                                    )
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        // LAN mDNS Rocker Tile
                                        val lanShape = RoundedCornerShape(18.dp)
                                        Column(
                                            modifier = Modifier
                                                .weight(1f)
                                                .height(114.dp)
                                                .cardSurface(lanShape)
                                                .then(
                                                    if (lan) Modifier.border(0.75.dp, Accent.copy(alpha = 0.45f), lanShape)
                                                    else Modifier,
                                                )
                                                .tactilePress { lan = !lan }
                                                .padding(14.dp),
                                            verticalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.SpaceBetween,
                                            ) {
                                                Text("LAN mDNS", color = Dim, fontSize = 10.5.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold)
                                                Box(Modifier.size(7.dp).clip(CircleShape).background(if (lan) Accent else Line))
                                            }
                                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                Text(if (lan) "ON" else "OFF", color = if (lan) Accent else Ink, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                                                Text("${status?.lanPeers ?: 0} local peers", color = Dim, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace, style = TabularNumStyle)
                                            }
                                        }

                                        // 2-HOP PRIVATE DHT Rocker Tile
                                        val privShape = RoundedCornerShape(18.dp)
                                        Column(
                                            modifier = Modifier
                                                .weight(1f)
                                                .height(114.dp)
                                                .cardSurface(privShape)
                                                .then(
                                                    if (privateRouting) Modifier.border(0.75.dp, Warn.copy(alpha = 0.55f), privShape)
                                                    else Modifier,
                                                )
                                                .tactilePress { privateRouting = !privateRouting }
                                                .padding(14.dp),
                                            verticalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.SpaceBetween,
                                            ) {
                                                Text("2-HOP DHT", color = Dim, fontSize = 10.5.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold)
                                                Box(Modifier.size(7.dp).clip(CircleShape).background(if (privateRouting) Warn else Line))
                                            }
                                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                Text(if (privateRouting) "ARMED" else "DIRECT", color = if (privateRouting) Warn else Ink, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                                                Text(
                                                    text = if (privateRouting) "●─G1─G2─●" else "Public swarm",
                                                    color = if (privateRouting) Warn else Dim,
                                                    fontSize = 11.sp,
                                                    fontFamily = FontFamily.Monospace,
                                                )
                                            }
                                        }
                                    }

                                    // Explicit aviation-style interlock banner when 2-Hop is armed
                                    if (privateRouting) {
                                        Text(
                                            text = "2-HOP INTERLOCK ACTIVE · P2P-only metadata forced · Clearnet BitTorrent DHT and public magnet publishing paused.",
                                            color = Warn,
                                            fontSize = 11.5.sp,
                                            lineHeight = 16.sp,
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .clip(ControlShape)
                                                .background(Warn.copy(alpha = 0.12f))
                                                .padding(horizontal = 12.dp, vertical = 9.dp),
                                        )
                                    }
                                }

                                // 02 · P2P METADATA & ARTWORK (Clean Hairline Controls — Key Input inside Tray!)
                                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    val forcedByPrivate = settings.privateRouting || privateRouting
                                    val effectiveP2pOnly = forcedByPrivate || metaState.p2pOnlyMetadata
                                    EngravedSectionHeader(
                                        index = "02",
                                        title = "Metadata & Artwork",
                                        statusText = if (effectiveP2pOnly) "P2P ONLY" else if (metaState.sources.isNotEmpty()) "${metaState.sources.size} CUSTOM" else null,
                                        statusColor = Accent,
                                    )
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .cardSurface(CardShape),
                                    ) {
                                        GroupedTrayRow(
                                            title = "P2P Metadata Sources",
                                            subtitle = if (metaState.sources.isNotEmpty()) "${metaState.sources.size} custom catalog${if (metaState.sources.size == 1) "" else "s"} added" else "Add peartube://meta/ catalogs",
                                            statusDot = if (metaState.sources.isNotEmpty()) Accent else Line,
                                            onClick = { activeTray = SettingsTray.MetaSources },
                                        )
                                        HorizontalDivider(
                                            modifier = Modifier.padding(horizontal = 16.dp),
                                            thickness = 0.5.dp,
                                            color = ListDivider,
                                        )
                                        Box(modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp)) {
                                            HardwareToggleLine(
                                                title = if (forcedByPrivate) "P2P-only metadata (Locked)" else "P2P-only metadata",
                                                subtitle = "Block clearnet Cinemeta and iTunes lookups.",
                                                checked = effectiveP2pOnly,
                                                enabled = !metaBusy && !forcedByPrivate,
                                                onToggle = { model.setP2pOnlyMetadata(it) },
                                            )
                                        }
                                        HorizontalDivider(
                                            modifier = Modifier.padding(horizontal = 16.dp),
                                            thickness = 0.5.dp,
                                            color = ListDivider,
                                        )
                                        Box(modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp)) {
                                            HardwareToggleLine(
                                                title = "Seed full metadata catalog",
                                                subtitle = "Cache artwork and metadata to help peers.",
                                                checked = metaState.seedFullMetadata,
                                                enabled = !metaBusy,
                                                onToggle = { model.setSeedFullMetadata(it) },
                                            )
                                        }
                                    }
                                    metaError?.let { Text(it, color = Danger, fontSize = 12.5.sp) }
                                    metaMessage?.let { Text(it, color = Accent, fontSize = 12.5.sp) }
                                }

                                // 03 · ADVANCED RELAYS & NODE SERVICES (Single Unified Hairline Plate)
                                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                    EngravedSectionHeader(index = "03", title = "Relays & Services")
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .cardSurface(CardShape),
                                    ) {
                                        GroupedTrayRow(
                                            title = "Blind Relays & Bootstrap",
                                            subtitle = if (relays.isNotBlank() || bootstrap.isNotBlank()) "Custom endpoints configured" else "Public Holepunch DHT",
                                            statusDot = if (relays.isNotBlank() || bootstrap.isNotBlank()) BrandHover else Line,
                                            onClick = { activeTray = SettingsTray.RelaysBootstrap },
                                        )
                                        HorizontalDivider(
                                            modifier = Modifier.padding(horizontal = 16.dp),
                                            thickness = 0.5.dp,
                                            color = ListDivider,
                                        )
                                        GroupedTrayRow(
                                            title = "Full Relay Mode",
                                            subtitle = "Global search, directory, and channel replication",
                                            statusDot = if (relayDraft.globalSearch || relayDraft.replicate) Accent else Line,
                                            onClick = { activeTray = SettingsTray.RelayMode },
                                        )
                                    }
                                }
                            }

                            SettingsWorkspace.Media -> {
                                // 02 · TEENAGE ENGINEERING 24-SEGMENT STORAGE RULER
                                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    LaunchedEffect(Unit) {
                                        model.refreshPins()
                                        model.refreshStagedCopies()
                                    }
                                    val choices = listOf(5, 10, 25, 50, 100, 0)
                                    val choiceLabels = listOf("5G", "10G", "25G", "50G", "100G", "∞")
                                    val cachedBytes = status?.cachedBytes ?: 0L
                                    val ownedBytes = (status?.blobBytes ?: 0L).coerceAtLeast(0L)
                                    // The engine reports the union of pinned and kept copies, excluding owned media.
                                    val heldBytes = (status?.pinnedBytes ?: 0L).coerceAtLeast(0L)
                                    val savedBytes = ownedBytes + heldBytes.coerceAtMost(Long.MAX_VALUE - ownedBytes)
                                    val progress = if (cacheMaxGb > 0) {
                                        (cachedBytes.toFloat() / (cacheMaxGb * MEDIA_GB)).coerceIn(0f, 1f)
                                    } else {
                                        0f
                                    }
                                    EngravedSectionHeader(
                                        index = "02",
                                        title = "Storage & Cache",
                                        statusText = if (cacheMaxGb == 0) "UNLIMITED" else "$cacheMaxGb GB CAP",
                                        statusColor = Pearl,
                                    )
                                    Text(
                                        text = "SAVED ON DEVICE",
                                        color = Dim,
                                        fontSize = 10.5.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                    Row(
                                        verticalAlignment = Alignment.Bottom,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(
                                            text = mediaSize(savedBytes),
                                            color = Ink,
                                            fontSize = 24.sp,
                                            fontWeight = FontWeight.Bold,
                                            letterSpacing = (-0.6).sp,
                                            style = TabularNumStyle,
                                        )
                                        Text(
                                            text = "KEPT UNTIL YOU REMOVE IT",
                                            color = Dim,
                                            fontSize = 11.5.sp,
                                            fontFamily = FontFamily.Monospace,
                                            modifier = Modifier.padding(bottom = 4.dp),
                                        )
                                    }
                                    Text(
                                        text = "Your channel: ${mediaSize(ownedBytes)} · Pinned and kept: ${mediaSize(heldBytes)}",
                                        color = Dim,
                                        fontSize = 12.sp,
                                    )
                                    if (pinnedItems.isNotEmpty()) {
                                        val shownPins = pinnedItems.sortedByDescending { it.at }.take(30)
                                        Column(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .cardSurface(CardShape)
                                                .padding(12.dp),
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            shownPins.forEach { pin ->
                                                Row(
                                                    modifier = Modifier.fillMaxWidth(),
                                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                ) {
                                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                        Text(
                                                            text = pin.title.ifBlank { pin.id.ifBlank { pin.key } },
                                                            color = Ink,
                                                            fontSize = 13.sp,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                        )
                                                        Text(
                                                            text = if (pin.size > 0L && pin.localBytes < pin.size) {
                                                                "${mediaSize(pin.localBytes)} of ${mediaSize(pin.size)} · Downloading…"
                                                            } else {
                                                                mediaSize(pin.size.coerceAtLeast(pin.localBytes))
                                                            },
                                                            color = Dim,
                                                            fontSize = 11.sp,
                                                            fontFamily = FontFamily.Monospace,
                                                            maxLines = 1,
                                                        )
                                                    }
                                                    Box(
                                                        modifier = Modifier
                                                            .cardSurface(PillShape)
                                                            .tactilePress { model.unpinKey(pin.key) }
                                                            .padding(horizontal = 13.dp, vertical = 7.dp),
                                                    ) {
                                                        Text(
                                                            text = "Remove",
                                                            color = Warn,
                                                            fontSize = 12.sp,
                                                            fontWeight = FontWeight.Medium,
                                                        )
                                                    }
                                                }
                                            }
                                            if (pinnedItems.size > shownPins.size) {
                                                Text(
                                                    text = "+${pinnedItems.size - shownPins.size} more",
                                                    color = Dim,
                                                    fontSize = 11.5.sp,
                                                )
                                            }
                                        }
                                    }
                                    Text(
                                        text = "VOLUNTEER CACHE",
                                        color = Dim,
                                        fontSize = 10.5.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                    Row(
                                        verticalAlignment = Alignment.Bottom,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(
                                            text = mediaSize(cachedBytes),
                                            color = Ink,
                                            fontSize = 36.sp,
                                            fontWeight = FontWeight.Bold,
                                            letterSpacing = (-1.1).sp,
                                            style = TabularNumStyle,
                                        )
                                        Text(
                                            text = if (cacheMaxGb == 0) "OF UNLIMITED" else "OF $cacheMaxGb GB",
                                            color = Dim,
                                            fontSize = 11.5.sp,
                                            fontFamily = FontFamily.Monospace,
                                            modifier = Modifier.padding(bottom = 6.dp),
                                        )
                                    }
                                    DiscreteLedBar(
                                        fraction = progress,
                                        segments = 24,
                                        modifier = if (cacheMaxGb > 0) Modifier.progressSemantics(progress) else Modifier,
                                        activeColor = BrandHover,
                                        warnColor = Warn,
                                        barHeight = 8.dp,
                                    )
                                    GlidingSegmentedRail(
                                        labels = choiceLabels,
                                        selectedIndex = choices.indexOf(cacheMaxGb).coerceAtLeast(0),
                                        onSelect = { idx ->
                                            val gb = choices[idx]
                                            cacheMaxGb = gb
                                            model.setCacheLimit(gb)
                                        },
                                        subtle = true,
                                        modifier = Modifier.testTag(ContractIds.settingsCacheMaxGb),
                                    )
                                    Text(
                                        text = "Space you lend to the network. Downloads don't count toward it.",
                                        color = Dim,
                                        fontSize = 12.5.sp,
                                        lineHeight = 17.5.sp,
                                    )
                                    FlowRow(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        if (model.supportsStorageBreakdown) {
                                            Box(
                                                modifier = Modifier
                                                    .cardSurface(PillShape)
                                                    .tactilePress(enabled = !storageBreakdownBusy) {
                                                        model.inspectStorageBreakdown()
                                                    }
                                                    .padding(horizontal = 13.dp, vertical = 7.dp),
                                            ) {
                                                Text(
                                                    text = if (storageBreakdownBusy) "Inspecting…" else "Inspect Storage",
                                                    color = Ink,
                                                    fontSize = 12.sp,
                                                    fontWeight = FontWeight.Medium,
                                                )
                                            }
                                        }
                                        Box(
                                            modifier = Modifier
                                                .cardSurface(PillShape)
                                                .tactilePress(enabled = !storageBreakdownBusy) {
                                                    model.clearCache(null)
                                                }
                                                .padding(horizontal = 13.dp, vertical = 7.dp),
                                        ) {
                                            Text(
                                                text = "Clear Cache",
                                                color = Warn,
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.Medium,
                                            )
                                        }
                                        if (storageBreakdown != null) {
                                            Box(
                                                modifier = Modifier
                                                    .cardSurface(PillShape)
                                                    .tactilePress {
                                                        // Copy the totals that the model holds at the tap: a clear can drop
                                                        // the shown ones before this screen draws again.
                                                        val report = model.storageBreakdown.value ?: return@tactilePress
                                                        val cm = context.getSystemService(android.content.Context.CLIPBOARD_SERVICE) as? android.content.ClipboardManager
                                                        cm?.setPrimaryClip(android.content.ClipData.newPlainText("PearTube Storage Breakdown", report.rawJson))
                                                        model.notice.value = "Copied storage breakdown JSON"
                                                    }
                                                    .padding(horizontal = 13.dp, vertical = 7.dp),
                                            ) {
                                                Text(
                                                    text = "Copy JSON",
                                                    color = Dim,
                                                    fontSize = 12.sp,
                                                    fontWeight = FontWeight.Medium,
                                                )
                                            }
                                        }
                                    }
                                    Text(
                                        text = "Clear Cache frees the volunteer cache. It never removes downloads.",
                                        color = Dim,
                                        fontSize = 12.sp,
                                        lineHeight = 16.sp,
                                    )
                                    stagedCopies?.takeIf { it.files > 0 }?.let { staged ->
                                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                            Text(
                                                text = "Downloaded files · ${mediaSize(staged.bytes)}",
                                                color = Ink,
                                                fontSize = 13.sp,
                                                fontWeight = FontWeight.Medium,
                                                style = TabularNumStyle,
                                            )
                                            if (staged.copyBytes > 0L) {
                                                StagedFilesRow(
                                                    text = "${mediaSize(staged.copyBytes)} also stored in full in your library.",
                                                    action = "Delete Copies",
                                                    onClick = { model.dropStagedCopies() },
                                                )
                                            }
                                            val kept = staged.bytes - staged.copyBytes
                                            if (kept > 0L) {
                                                Text(
                                                    text = "${mediaSize(kept)} kept because no complete library copy was found on this device.",
                                                    color = Dim,
                                                    fontSize = 12.sp,
                                                    lineHeight = 16.sp,
                                                )
                                            }
                                        }
                                    }
                                    storageBreakdownError?.let {
                                        Text(it, color = Danger, fontSize = 12.sp)
                                    }
                                    storageBreakdown?.let { report ->
                                        Column(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .cardSurface(CardShape)
                                                .padding(12.dp),
                                            verticalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            Text(
                                                text = "CORESTORE DISK (${report.activeStorageFolder.ifBlank { "active" }})",
                                                color = Dim,
                                                fontSize = 10.5.sp,
                                                fontFamily = FontFamily.Monospace,
                                            )
                                            Text(
                                                text = "DB ${mediaSize(report.corestoreDiskBytes)} · .blob ${mediaSize(report.blobFileBytes)} (${report.blobFileCount}) · .sst ${mediaSize(report.sstBytes)} · WAL ${mediaSize(report.walBytes)}",
                                                color = Ink,
                                                fontSize = 11.5.sp,
                                                fontFamily = FontFamily.Monospace,
                                            )
                                            if (report.rocksdbLiveBytes != null && report.rocksdbDeadEstimateBytes != null) {
                                                Text(
                                                    text = "RocksDB live ${mediaSize(report.rocksdbLiveBytes)} · dead est ${mediaSize(report.rocksdbDeadEstimateBytes)}",
                                                    color = Dim,
                                                    fontSize = 11.5.sp,
                                                    fontFamily = FontFamily.Monospace,
                                                )
                                            }
                                            Text(
                                                text = "CORES (${report.totalCores}): owned ${mediaSize(report.owned.localBytes)} (${report.owned.nonEmptyCount}) · catalog ${mediaSize(report.cachedCatalog.localBytes)} (${report.cachedCatalog.nonEmptyCount}) · kept ${mediaSize(report.kept.localBytes)} · pinned ${mediaSize(report.pinned.localBytes)} (${report.pinned.nonEmptyCount})",
                                                color = Ink,
                                                fontSize = 11.5.sp,
                                                fontFamily = FontFamily.Monospace,
                                            )
                                            val unavailSuffix = if (report.unavailableCount > 0) " · ${report.unavailableCount} unreadable" else ""
                                            Text(
                                                text = "LRU unindexed ${mediaSize(report.cachedLruUnindexed.localBytes)} (${report.cachedLruUnindexed.nonEmptyCount}) · system ${mediaSize(report.channelOrSystem.localBytes)} (${report.channelOrSystem.count}) · unclassified ${mediaSize(report.unclassified.localBytes)} (${report.unclassified.nonEmptyCount})$unavailSuffix",
                                                color = if (report.unclassified.localBytes > 0L || report.cachedLruUnindexed.localBytes > 0L || report.unavailableCount > 0) Warn else Dim,
                                                fontSize = 11.5.sp,
                                                fontFamily = FontFamily.Monospace,
                                            )
                                            UnlistedFiles(report.unlistedFiles, model::openUriOrKey)
                                            StorageFolders("STORAGE FOLDERS", report.storageSubdirs)
                                            StorageFolders("APP DIRS", report.androidDirs)
                                        }
                                    }
                                }
                            }

                            SettingsWorkspace.Playback -> {
                                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    val styles = NavbarStyle.entries
                                    val activeStyle = NavbarLabState.style
                                    EngravedSectionHeader(
                                        index = "01",
                                        title = "Bottom Bar Lab",
                                        statusText = activeStyle.shortLabel,
                                        statusColor = BrandHover,
                                    )
                                    GlidingSegmentedRail(
                                        labels = styles.map { it.shortLabel },
                                        selectedIndex = styles.indexOf(activeStyle).coerceAtLeast(0),
                                        onSelect = { idx ->
                                            val chosen = styles[idx]
                                            NavbarLabState.style = chosen
                                            model.setNavbarStyleName(chosen.name)
                                        },
                                        height = 42.dp,
                                        subtle = true,
                                    )
                                    Text(activeStyle.summary, color = Dim, fontSize = 12.5.sp, lineHeight = 17.5.sp)
                                    if (activeStyle == NavbarStyle.KineticPendulum) {
                                        HardwareToggleLine(
                                            title = "Anchor Pendulum on right thumb",
                                            checked = NavbarLabState.pendulumOnRight,
                                            onToggle = { onRight ->
                                                NavbarLabState.pendulumOnRight = onRight
                                                model.setPendulumOnRight(onRight)
                                            },
                                        )
                                    }
                                }
                                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                    EngravedSectionHeader(
                                        index = "02",
                                        title = "Playback & MIDI",
                                        statusText = if (bankSelected) "SF2 LOADED" else "DEFAULT SYNTH",
                                        statusColor = if (bankSelected) Accent else Dim,
                                    )
                                    bankError?.let { Text(it, color = Danger, fontSize = 12.5.sp) }
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .cardSurface(CardShape)
                                            .padding(14.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        ProviderMonogramBadge(code = "SF2", tint = if (bankSelected) Accent else Dim)
                                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                            Text("SoundFont 2 Bank", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                                            Text("Up to 256 MiB · Saved locally", color = Dim, fontSize = 11.5.sp)
                                        }
                                        Box(
                                            modifier = Modifier
                                                .clip(PillShape)
                                                .background(Pearl)
                                                .tactilePress(enabled = !bankBusy) { pickBank.launch(arrayOf("*/*")) }
                                                .padding(horizontal = 13.dp, vertical = 7.dp),
                                        ) {
                                            Text(if (bankBusy) "…" else "Load", color = PearlInk, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                                        }
                                        if (bankSelected) {
                                            Box(
                                                modifier = Modifier
                                                    .clip(PillShape)
                                                    .background(Danger.copy(alpha = 0.14f))
                                                    .tactilePress(enabled = !bankBusy) { model.clearSoundFont() }
                                                    .padding(horizontal = 11.dp, vertical = 7.dp),
                                            ) {
                                                Text("Eject", color = Danger, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                                            }
                                        }
                                    }
                                }
                            }
                            SettingsWorkspace.Support -> {
                                AboutThisBuildRow()
                                DiagnosticsRow(model)
                            }
                        }
                    }
                }
            }
        }

        // FLOATING DIRTY-STATE PEARL COMMIT BAR (only appears when deferred node settings changed)
        AnimatedVisibility(
            visible = hasPendingNodeChanges,
            enter = fadeIn() + slideInVertically { it / 2 },
            exit = fadeOut() + slideOutVertically { it / 2 },
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(horizontal = 18.dp, vertical = 14.dp),
        ) {
            HeroPrimaryButton(
                text = "Apply Node Changes",
                icon = CheckIcon,
                shape = PillShape,
                onClick = { saveSettings() },
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .testTag(ContractIds.settingsSave),
            )
        }
    }

    // FAMILY-STYLE DYNAMIC TRAYS FOR SECONDARY FORMS
    when (activeTray) {
        SettingsTray.ChannelKeys -> {
            DynamicInstrumentTray(
                eyebrow = "CHANNELS & RECOVERY",
                title = "Channel Keys",
                onDismiss = { activeTray = null },
            ) {
                Field("Follow channels", "One peartube://channel/… link per line.") {
                    KeyField(sources, singleLine = false) { sources = it }
                }
                Hint("Your 12-word recovery phrase is shown only once during setup and is never stored on this device.")
                HeroPrimaryButton(
                    text = "Save Channels",
                    shape = PillShape,
                    onClick = {
                        saveSettings(clearLegacyTracker = true)
                        activeTray = null
                    },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
                )
            }
        }

        SettingsTray.Soulseek -> {
            DynamicInstrumentTray(
                eyebrow = "MUSIC NETWORK",
                title = "Soulseek Credentials",
                onDismiss = { activeTray = null },
            ) {
                OutlinedTextField(
                    value = slskUser,
                    onValueChange = { slskUser = it },
                    singleLine = true,
                    label = { Text("Username") },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = slskPass,
                    onValueChange = { slskPass = it },
                    singleLine = true,
                    label = { Text("Password") },
                    placeholder = { Text(if (soulseek.passwordSet) "Saved on this device" else "Enter password") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                HardwareToggleLine("Share public music with Soulseek peers", slskShare, !soulseekBusy) { slskShare = it }
                soulseekError?.let { Text(it, color = Danger, fontSize = 12.5.sp) }
                soulseekMessage?.let { Text(it, color = Accent, fontSize = 12.5.sp) }
                HeroPrimaryButton(
                    text = if (soulseekBusy) "Saving…" else "Save Soulseek",
                    enabled = !soulseekBusy,
                    shape = PillShape,
                    onClick = {
                        model.saveSoulseekSettings(slskUser, slskPass.takeIf { it.isNotEmpty() }, slskShare)
                        slskPass = ""
                        activeTray = null
                    },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
                )
            }
        }

        SettingsTray.MetaSources -> {
            DynamicInstrumentTray(
                eyebrow = "P2P CATALOGS",
                title = "Metadata Sources",
                onDismiss = { activeTray = null },
            ) {
                if (metaState.sources.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        metaState.sources.forEach { src ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(ControlShape)
                                    .background(Bg)
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(src.alias.ifBlank { "Metadata ${src.key.take(8)}" }, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text("peartube://meta/${src.key.take(12)}…", color = Dim, fontSize = 11.sp, fontFamily = FontFamily.Monospace)
                                }
                                Box(
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .background(Danger.copy(alpha = 0.14f))
                                        .tactilePress(enabled = !metaBusy) { model.removeMetaSource(src.key) }
                                        .padding(horizontal = 10.dp, vertical = 6.dp),
                                ) {
                                    Text("Remove", color = Danger, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold)
                                }
                            }
                        }
                    }
                }
                OutlinedTextField(
                    value = metaInput,
                    onValueChange = { metaInput = it },
                    singleLine = true,
                    label = { Text("peartube://meta/… or 64-hex key") },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                    shape = CardShape,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                metaError?.let { Text(it, color = Danger, fontSize = 12.5.sp) }
                metaMessage?.let { Text(it, color = Accent, fontSize = 12.5.sp) }
                HeroPrimaryButton(
                    text = if (metaBusy) "Adding…" else "Add Metadata Source",
                    enabled = !metaBusy && metaInput.isNotBlank(),
                    shape = PillShape,
                    onClick = {
                        val toAdd = metaInput.trim()
                        metaInput = ""
                        model.addMetaSource(toAdd)
                    },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
                )
            }
        }

        SettingsTray.RelaysBootstrap -> {
            DynamicInstrumentTray(
                eyebrow = "ADVANCED NETWORK",
                title = "Relays & Bootstrap",
                onDismiss = { activeTray = null },
            ) {
                Field("Blind relays", "Optional relay keys for networks where peers cannot connect directly.") {
                    KeyField(relays, singleLine = false) { relays = it }
                }
                Field("DHT bootstrap", "Optional host:port list for a private DHT. Empty uses public DHT.") {
                    KeyField(bootstrap, singleLine = false) { bootstrap = it }
                }
                HeroPrimaryButton(
                    text = "Apply Routing",
                    shape = PillShape,
                    onClick = {
                        saveSettings()
                        activeTray = null
                    },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
                )
            }
        }

        SettingsTray.RelayMode -> {
            DynamicInstrumentTray(
                eyebrow = "NODE SERVICES",
                title = "Full Relay Mode",
                onDismiss = { activeTray = null },
            ) {
                HardwareToggleLine("Answer global searches", relayDraft.globalSearch, !relayBusy, "Offer locally verified media to peers.") {
                    relayDraft = relayDraft.copy(globalSearch = it)
                }
                HardwareToggleLine("List followed channels in directory", relayDraft.directory, !relayBusy) {
                    relayDraft = relayDraft.copy(directory = it)
                }
                HardwareToggleLine("Mirror & replicate channels", relayDraft.replicate, !relayBusy, "${relayDraft.replicateMbps} Mbps cap · ${relayDraft.replicateFreeGb} GB min free") {
                    relayDraft = relayDraft.copy(replicate = it)
                }
                HardwareToggleLine("Auto-rechunk legacy blobs", relayDraft.rechunk, !relayBusy) {
                    relayDraft = relayDraft.copy(rechunk = it)
                }
                relayMessage?.let { Text(it, color = Accent, fontSize = 12.sp) }
                HeroPrimaryButton(
                    text = if (relayBusy) "Applying…" else "Apply Relay Settings",
                    enabled = !relayBusy && apiBase.isNotEmpty(),
                    shape = PillShape,
                    onClick = {
                        relayScope.launch {
                            relayBusy = true
                            relayMessage = null
                            val payload = JSONObject()
                                .put("globalSearch", relayDraft.globalSearch)
                                .put("directory", relayDraft.directory)
                                .put("replicate", relayDraft.replicate)
                                .put("rechunk", relayDraft.rechunk)
                            LoopbackApi { apiBase }.updateRelaySettings(payload)
                                .onSuccess { updated ->
                                    relayDraft = updated
                                    relayMessage = if (updated.restartNeeded.isEmpty()) "Relay settings applied live."
                                    else "Saved. Reconnect required for: ${updated.restartNeeded.joinToString(", ")}"
                                }
                                .onFailure { err -> relayMessage = err.message ?: "Could not update relay settings." }
                            relayBusy = false
                        }
                    },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
                )
            }
        }

        null -> Unit
    }
}

/** Which build this is: version, source commit, engine and build type. A tap copies it as one line for bug reports. */
@Composable
private fun AboutThisBuildRow() {
    val build = remember { appBuildProvenance() }
    val copyText = rememberCopyText()
    var copied by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .tactilePress {
                copyText(build.summary)
                copied = true
            }
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text("About this build", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        build.rows.forEach { (label, value) ->
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(label, color = Dim, fontSize = 12.sp, modifier = Modifier.width(64.dp))
                Text(value, color = Ink, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
            }
        }
        Text(if (copied) "Copied" else "Tap to copy for a bug report", color = Dim, fontSize = 11.5.sp)
    }
}

/** Copy / Share diagnostics: a redacted log for bug reports that still works when the engine is stuck. */
@Composable
private fun DiagnosticsRow(model: AppModel) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val copyText = rememberCopyText()
    var busy by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf<String?>(null) }
    fun export(then: (String) -> Unit) {
        busy = true
        note = null
        scope.launch {
            try {
                then(model.diagnosticsExport())
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                note = "PearTube couldn't build the diagnostics."
            } finally {
                busy = false
            }
        }
    }
    Column(
        modifier = Modifier.fillMaxWidth().cardSurface(CardShape).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("Diagnostics", color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        Text(
            note ?: "The engine log, the last crash and this build, for a bug report. No keys, phrases or addresses.",
            color = Dim,
            fontSize = 11.5.sp,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf(
                "Copy diagnostics" to { text: String -> copyText(text); note = "Copied" },
                "Share diagnostics" to { text: String -> note = Diagnostics.share(context, text) },
            ).forEach { (label, then) ->
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(Pearl)
                        .tactilePress(enabled = !busy) { export(then) }
                        .padding(horizontal = 13.dp, vertical = 7.dp),
                ) {
                    Text(if (busy) "…" else label, color = PearlInk, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

@Composable
private fun GroupedTrayRow(
    title: String,
    subtitle: String,
    statusDot: Color,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .tactilePress(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.size(7.dp).clip(CircleShape).background(statusDot))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = Ink, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(subtitle, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(17.dp))
    }
}

@Composable
private fun Field(label: String, hint: String, input: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text(label, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        Hint(hint)
        input()
    }
}

@Composable
private fun Hint(text: String) = Text(text, color = Dim, fontSize = 12.sp, lineHeight = 16.5.sp)

@Composable
private fun KeyField(value: String, singleLine: Boolean, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        singleLine = singleLine,
        minLines = if (singleLine) 1 else 3,
        shape = CardShape,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
        colors = fieldColors(),
        modifier = Modifier.fillMaxWidth(),
    )
}

@Composable
private fun StagedFilesRow(text: String, action: String, onClick: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, color = Dim, fontSize = 12.sp, lineHeight = 16.sp, modifier = Modifier.weight(1f))
        Box(
            modifier = Modifier
                .cardSurface(PillShape)
                .tactilePress(onClick = onClick)
                .padding(horizontal = 13.dp, vertical = 7.dp),
        ) {
            Text(action, color = Warn, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
    }
}
