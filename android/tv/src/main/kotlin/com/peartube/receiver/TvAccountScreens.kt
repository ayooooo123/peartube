package com.peartube.receiver

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.LoopbackApi
import com.peartube.app.RelayPeerSettings
import com.peartube.shared.QrCodeView
import com.peartube.shared.formatBytes
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
fun TvAccountScreen(model: TvModel) {
    val identity by model.identity.collectAsState()
    val syncStatus by model.accountSyncStatus.collectAsState()
    val vaultStatus by model.vaultStatus.collectAsState()
    val settings by model.settings.collectAsState()
    val status by model.status.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val scope = rememberCoroutineScope()

    var lanDiscovery by remember(settings) { mutableStateOf(settings.lanDiscovery) }
    var privateRouting by remember(settings) { mutableStateOf(settings.privateRouting) }
    var p2pOnlyMeta by remember(settings) { mutableStateOf(settings.p2pOnlyMetadata) }
    var cacheMaxGb by remember(settings) { mutableIntStateOf(settings.cacheMaxGb.coerceIn(0, 500)) }
    var renameKey by remember { mutableStateOf<String?>(null) }
    var renameDraft by remember { mutableStateOf("") }
    var showRelayAdvanced by remember { mutableStateOf(false) }
    var relayDraft by remember { mutableStateOf(RelayPeerSettings()) }
    var relayBusy by remember { mutableStateOf(false) }
    var relayMessage by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(showRelayAdvanced, apiUrl) {
        val base = apiUrl?.takeIf { it.isNotBlank() } ?: return@LaunchedEffect
        if (!showRelayAdvanced) return@LaunchedEffect
        relayBusy = true
        LoopbackApi { base }.getRelaySettings()
            .onSuccess { relayDraft = it }
            .onFailure { relayMessage = it.message }
        relayBusy = false
    }

    val syncFocus = remember { FocusRequester() }
    val accountListState = rememberLazyListState()
    LaunchedEffect(Unit) {
        delay(180)
        runCatching { syncFocus.requestFocus() }
        accountListState.scrollToItem(0)
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        TvSectionHeader(
            title = "Account, Sync & TV Settings",
            subtitle = "Link this TV to your PearTube account, approve other devices, or adjust network privacy.",
            trailing = {
                TvFocusButton(
                    label = "Sync Now",
                    modifier = Modifier.focusRequester(syncFocus),
                    onClick = { model.syncFromAccount() },
                )
            },
        )
        LazyColumn(
            state = accountListState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            contentPadding = PaddingValues(top = 2.dp, bottom = 28.dp),
        ) {

        // Sync & Linking Card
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
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("Account Sync", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        val syncLine = when {
                            vaultStatus.configured && vaultStatus.locked -> "Vault locked · unlock to sync account state"
                            syncStatus.open -> "Encrypted sync active · ${syncStatus.recordCount} records · ${syncStatus.authenticatedPeers} peers"
                            else -> "Standalone TV identity · pair with your phone or Mac to share library & providers"
                        }
                        Text(syncLine, color = TvDim, fontSize = 13.sp)
                        identity?.channel?.takeIf { it.isNotBlank() }?.let { ch ->
                            Text("Channel: ${ch.take(16)}…${ch.takeLast(8)}", color = TvMuted, fontSize = 12.sp)
                        }
                    }
                    TvBadge(
                        text = if (syncStatus.open && !vaultStatus.locked) "Synced" else if (vaultStatus.locked) "Locked" else "Local",
                        color = if (syncStatus.open && !vaultStatus.locked) TvAccent else TvWarn,
                        background = if (syncStatus.open && !vaultStatus.locked) TvAccentSoft else TvWarnSoft,
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    TvFocusButton("Link TV to Account", primary = true, onClick = model::openPairJoinOverlay)
                    TvFocusButton("Add Another Device", onClick = model::startAddDevice)
                }
            }
        }

        // Vault Card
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
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("Passphrase Vault", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        val desc = when {
                            !vaultStatus.configured -> "Optional passphrase protection for account keys on this TV."
                            vaultStatus.locked -> "Vault is locked (${vaultStatus.pendingCount} pending updates queued)."
                            else -> "Vault is unlocked and syncing."
                        }
                        Text(desc, color = TvDim, fontSize = 13.sp)
                    }
                    if (!vaultStatus.configured) {
                        TvFocusButton("Set Up Passphrase", onClick = model::openVaultUnlockOverlay)
                    } else if (vaultStatus.locked) {
                        TvFocusButton("Unlock Vault", primary = true, onClick = model::openVaultUnlockOverlay)
                    } else {
                        TvFocusButton("Lock Vault", accent = TvWarn, onClick = model::lockVault)
                    }
                }
            }
        }

        // Linked Devices (equal owners)
        val writers = identity?.writers.orEmpty()
        val ownerCount = writers.count { it.role.equals("owner", ignoreCase = true) }
        if (writers.isNotEmpty()) {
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
                    Text("Paired Devices (${writers.size})", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    writers.forEach { w ->
                        val customAlias = w.alias.takeIf { it.isNotBlank() && !it.equals("primary", ignoreCase = true) }
                        val title = customAlias ?: if (w.selfDevice) "This TV" else "Paired device (${w.key.take(6)})"
                        val canRemove = !w.selfDevice && identity?.role == "owner" && (!w.role.equals("owner", ignoreCase = true) || ownerCount > 1)
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(TvSurface)
                                .border(1.dp, TvLine, RoundedCornerShape(12.dp))
                                .padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(if (w.selfDevice && customAlias != null) "$title (This TV)" else title, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                                    Text(if (w.selfDevice) "This TV · Owner" else "Paired device · Owner", color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                TvFocusButton("Rename", onClick = {
                                    renameKey = w.key
                                    renameDraft = customAlias.orEmpty()
                                })
                                if (canRemove) {
                                    TvFocusButton("Remove", accent = TvDanger, onClick = { model.revokeWriter(w.key) })
                                }
                            }
                            if (renameKey == w.key) {
                                TvTextField(
                                    value = renameDraft,
                                    onValueChange = { renameDraft = it },
                                    placeholder = title,
                                    imeAction = ImeAction.Done,
                                    onSubmit = {
                                        val clean = renameDraft.trim()
                                        if (clean.isNotEmpty()) {
                                            model.renameWriter(w.key, clean)
                                            renameKey = null
                                        }
                                    },
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                    TvFocusButton("Save", primary = true, onClick = {
                                        val clean = renameDraft.trim()
                                        if (clean.isNotEmpty()) {
                                            model.renameWriter(w.key, clean)
                                            renameKey = null
                                        }
                                    })
                                    TvFocusButton("Cancel", onClick = { renameKey = null })
                                }
                            }
                        }
                    }
                }
            }
        }

        // Network & Storage Settings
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
                TvSectionHeader("Network & Storage")
                TvSwitchRow(
                    title = "LAN Discovery & Direct Cast",
                    subtitle = "Discover peers and cast devices over local Wi-Fi/Ethernet.",
                    checked = lanDiscovery,
                    onToggle = { lanDiscovery = it },
                )
                TvSwitchRow(
                    title = "Private 2-Hop P2P Routing",
                    subtitle = "Route P2P traffic through privacy guard relays.",
                    checked = privateRouting,
                    onToggle = { privateRouting = it },
                )
                TvSwitchRow(
                    title = "P2P-Only Metadata & Artwork",
                    subtitle = "Never contact clearnet metadata/artwork servers; fail closed.",
                    checked = p2pOnlyMeta,
                    onToggle = { p2pOnlyMeta = it },
                )
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(TvSurface)
                        .border(1.dp, TvLine, RoundedCornerShape(14.dp))
                        .padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f)) {
                        val ceilingText = if (cacheMaxGb == 0) "Unlimited (Relay)" else "$cacheMaxGb GB"
                        Text("Cache Ceiling: $ceilingText", color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        val usedTxt = status?.let { "Using ${formatBytes(it.cachedBytes)} of ${formatBytes(it.cacheMaxBytes)}" } ?: ""
                        if (usedTxt.isNotEmpty()) Text(usedTxt, color = TvDim, fontSize = 12.sp)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TvFocusButton("-5 GB", onClick = { cacheMaxGb = (cacheMaxGb - 5).coerceAtLeast(0) })
                        TvFocusButton("+5 GB", onClick = { cacheMaxGb = (cacheMaxGb + 5).coerceAtMost(500) })
                        TvFocusButton("Clear Cache", accent = TvWarn, onClick = model::clearCache)
                    }
                }
                TvFocusButton("Apply Network & Storage Settings", primary = true, onClick = {
                    model.updateNetworkSettings(
                        lanDiscovery = lanDiscovery,
                        privateRouting = privateRouting,
                        p2pOnlyMetadata = p2pOnlyMeta,
                        cacheMaxGb = cacheMaxGb,
                    )
                })
            }
        }

        // Progressive Disclosure: Full Relay & Advanced Mode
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
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("Relay & Advanced Mode", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        Text(
                            "Optionally run this TV as a full PearTube relay: answer global searches, mirror channels, and seed P2P metadata.",
                            color = TvDim,
                            fontSize = 13.sp,
                        )
                    }
                    TvFocusButton(
                        label = if (showRelayAdvanced) "Hide Advanced" else "Configure Relay",
                        onClick = { showRelayAdvanced = !showRelayAdvanced },
                    )
                }

                if (showRelayAdvanced) {
                    TvSwitchRow(
                        title = "Answer Global Searches",
                        subtitle = "Offer verified media held on this TV to other PearTube peers.",
                        checked = relayDraft.globalSearch,
                        onToggle = { relayDraft = relayDraft.copy(globalSearch = it) },
                    )
                    TvSwitchRow(
                        title = "List Followed Channels in Directory",
                        subtitle = "Publish followed channels so other peers can discover them.",
                        checked = relayDraft.directory,
                        onToggle = { relayDraft = relayDraft.copy(directory = it) },
                    )
                    TvSwitchRow(
                        title = "Mirror & Replicate Channels",
                        subtitle = "Keep followed libraries seeded in the background (${relayDraft.replicateMbps} Mbps cap).",
                        checked = relayDraft.replicate,
                        onToggle = { relayDraft = relayDraft.copy(replicate = it) },
                    )
                    TvSwitchRow(
                        title = "Seed Full P2P Metadata & Artwork",
                        subtitle = "Share posters, backdrops, and metadata graphs with other peers.",
                        checked = relayDraft.seedFullMetadata,
                        onToggle = { relayDraft = relayDraft.copy(seedFullMetadata = it) },
                    )
                    TvSwitchRow(
                        title = "Auto-Rechunk Legacy Blobs",
                        subtitle = "Convert older shared blob slots into uniform 512 KiB cores.",
                        checked = relayDraft.rechunk,
                        onToggle = { relayDraft = relayDraft.copy(rechunk = it) },
                    )
                    relayMessage?.let { msg ->
                        Text(msg, color = TvAccent, fontSize = 13.sp)
                    }
                    TvFocusButton(
                        label = "Apply Relay Settings",
                        primary = true,
                        busy = relayBusy,
                        onClick = {
                            val base = apiUrl?.takeIf { it.isNotBlank() } ?: return@TvFocusButton
                            scope.launch {
                                relayBusy = true
                                relayMessage = null
                                val payload = JSONObject()
                                    .put("globalSearch", relayDraft.globalSearch)
                                    .put("directory", relayDraft.directory)
                                    .put("replicate", relayDraft.replicate)
                                    .put("seedFullMetadata", relayDraft.seedFullMetadata)
                                    .put("rechunk", relayDraft.rechunk)
                                LoopbackApi { base }.updateRelaySettings(payload)
                                    .onSuccess { updated ->
                                        relayDraft = updated
                                        relayMessage = if (updated.restartNeeded.isEmpty()) {
                                            "Relay settings applied live."
                                        } else {
                                            "Saved. Reconnect required for: ${updated.restartNeeded.joinToString(", ")}"
                                        }
                                    }
                                    .onFailure { err ->
                                        relayMessage = err.message ?: "Failed to update relay settings."
                                    }
                                relayBusy = false
                            }
                        },
                    )
                }
            }
        }
        }
    }
}

@Composable
fun TvPairJoinOverlay(model: TvModel) {
    val pairBusy by model.pairBusy.collectAsState()
    val pairError by model.pairError.collectAsState()
    var input by remember { mutableStateOf("") }

    TvModalOverlay(
        title = "Link This TV to Your Account",
        subtitle = "On your phone or Mac, open Settings → Account & Devices → Add a device, then enter the PT-... code here (or enter your 12/24-word recovery phrase).",
        onDismiss = model::dismissOverlay,
        maxWidth = 720.dp,
    ) {
        pairError?.let { err ->
            TvBanner(text = err, isError = true)
        }
        TvTextField(
            value = input,
            onValueChange = { input = it },
            placeholder = "PT-XXXX-XXXX-... or 12/24 recovery words",
            imeAction = ImeAction.Done,
            onSubmit = {
                val trimmed = input.trim()
                if (trimmed.contains(' ') && trimmed.split(Regex("\\s+")).size >= 12) {
                    model.linkWithRecoveryPhrase(trimmed)
                } else {
                    model.joinDeviceWithInvite(trimmed)
                }
            },
        )
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            TvFocusButton(
                label = "Link with Invite Code",
                primary = true,
                busy = pairBusy,
                onClick = { model.joinDeviceWithInvite(input) },
            )
            TvFocusButton(
                label = "Link with Recovery Phrase",
                busy = pairBusy,
                onClick = { model.linkWithRecoveryPhrase(input) },
            )
        }
    }
}

@Composable
fun TvPairApproveOverlay(model: TvModel) {
    val pairStatus by model.pairStatus.collectAsState()
    val pairBusy by model.pairBusy.collectAsState()
    val pairError by model.pairError.collectAsState()
    val approveFocus = remember { FocusRequester() }
    val refreshFocus = remember { FocusRequester() }
    val req = pairStatus.pendingRequest

    LaunchedEffect(req?.requestId) {
        delay(80)
        if (req != null) {
            runCatching { approveFocus.requestFocus() }
        } else {
            runCatching { refreshFocus.requestFocus() }
        }
    }

    TvModalOverlay(
        title = "Add Another Device to This TV's Account",
        subtitle = "Scan this QR code on a new device to join this TV's account. To join your phone's existing account instead, use Link TV to Account.",
        onDismiss = model::cancelAddDevice,
        maxWidth = 760.dp,
        autoFocusClose = false,
    ) {
        pairError?.let { err ->
            TvBanner(text = err, isError = true)
        }

        if (req != null) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(16.dp))
                    .background(TvBrandSoft)
                    .border(1.5.dp, TvAccent, RoundedCornerShape(16.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("Pairing Request from ${req.deviceName}", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Text("Confirm that the security code matches on both devices:", color = TvDim, fontSize = 14.sp)
                Text(req.sasCode, color = TvAccent, fontSize = 28.sp, fontWeight = FontWeight.Bold, letterSpacing = 2.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvFocusButton(
                        label = "Approve & Link",
                        primary = true,
                        busy = pairBusy,
                        onClick = { model.approvePairing(req.requestId) },
                        modifier = Modifier.focusRequester(approveFocus),
                    )
                    TvFocusButton("Deny", accent = TvDanger, busy = pairBusy, onClick = { model.denyPairing(req.requestId) })
                }
            }
        } else {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(24.dp)) {
                Box(Modifier.size(200.dp), contentAlignment = Alignment.Center) {
                    if (pairStatus.uri.isNotBlank()) QrCodeView(pairStatus.uri, Modifier.fillMaxSize())
                    else CircularProgressIndicator(color = TvAccent)
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (pairStatus.code.isNotBlank()) {
                        Text("Pairing Code", color = TvDim, fontSize = 13.sp)
                        Text(pairStatus.code, color = TvInk, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    }
                    Text("Waiting for device to connect…", color = TvDim, fontSize = 14.sp)
                    TvFocusButton(
                        label = "Refresh Status",
                        onClick = model::refreshAccountDetails,
                        modifier = Modifier.focusRequester(refreshFocus),
                    )
                }
            }
        }
    }
}

@Composable
fun TvVaultUnlockOverlay(model: TvModel) {
    val vaultStatus by model.vaultStatus.collectAsState()
    val vaultBusy by model.vaultBusy.collectAsState()
    val vaultError by model.vaultError.collectAsState()
    var passphrase by remember { mutableStateOf("") }

    val configured = vaultStatus.configured
    TvModalOverlay(
        title = if (configured) "Unlock TV Vault" else "Set Up Passphrase Vault",
        subtitle = if (configured) "Enter your passphrase to unlock account sync on this TV."
        else "Protect your account keys on this TV with a passphrase (minimum 6 characters).",
        onDismiss = model::dismissOverlay,
        maxWidth = 640.dp,
    ) {
        vaultError?.let { err ->
            TvBanner(text = err, isError = true)
        }
        TvTextField(
            value = passphrase,
            onValueChange = { passphrase = it },
            placeholder = "Passphrase",
            secret = true,
            imeAction = ImeAction.Done,
            onSubmit = {
                if (configured) model.unlockPassphraseVault(passphrase)
                else model.setupPassphraseVault(passphrase)
            },
        )
        TvFocusButton(
            label = if (configured) "Unlock" else "Enable Passphrase Vault",
            primary = true,
            busy = vaultBusy,
            onClick = {
                if (configured) model.unlockPassphraseVault(passphrase)
                else model.setupPassphraseVault(passphrase)
            },
        )
    }
}

@Composable
fun TvPendingMigrationOverlay(model: TvModel) {
    val pending by model.pendingMigration.collectAsState()
    val pairBusy by model.pairBusy.collectAsState()
    val pairError by model.pairError.collectAsState()
    val item = pending ?: return

    TvModalOverlay(
        title = "Keep Existing TV Library?",
        subtitle = "This TV currently holds ${item.localEntryCount} local item(s). Choose whether to import them into your linked account or replace them.",
        onDismiss = model::dismissLocalMigration,
        maxWidth = 680.dp,
    ) {
        pairError?.let { err ->
            TvBanner(text = err, isError = true)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            TvFocusButton(
                label = "Import & Link",
                primary = true,
                busy = pairBusy,
                onClick = { model.resolveLocalMigration(importLocalItems = true) },
            )
            TvFocusButton(
                label = "Replace with Account",
                accent = TvWarn,
                busy = pairBusy,
                onClick = { model.resolveLocalMigration(importLocalItems = false) },
            )
        }
    }
}
