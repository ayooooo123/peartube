package com.peartube.receiver

import android.content.ClipData
import android.content.ClipboardManager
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AccountSyncStatus
import com.peartube.app.IdentityInfo
import com.peartube.app.LoopbackApi
import com.peartube.app.RelayPeerSettings
import com.peartube.app.VaultStatus
import com.peartube.shared.BuildProvenance
import com.peartube.shared.QrCodeView
import com.peartube.shared.formatBytes
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
fun TvAccountScreen(model: TvModel) {
    val firstRun by model.firstRunState.collectAsState()
    val identity by model.identity.collectAsState()
    val syncStatus by model.accountSyncStatus.collectAsState()
    val vaultStatus by model.vaultStatus.collectAsState()
    val settings by model.settings.collectAsState()
    val status by model.status.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()
    val scope = rememberCoroutineScope()

    val accountMode = firstRun.accountMode
    val isGuest = accountMode.isGuestLike
    val isLinked = accountMode == TvAccountMode.Linked

    var lanDiscovery by remember(settings) { mutableStateOf(settings.lanDiscovery) }
    var privateRouting by remember(settings) { mutableStateOf(settings.privateRouting) }
    var p2pOnlyMeta by remember(settings) { mutableStateOf(settings.p2pOnlyMetadata) }
    var cacheMaxGb by remember(settings) { mutableIntStateOf(settings.cacheMaxGb.coerceIn(0, 500)) }
    var renameKey by remember { mutableStateOf<String?>(null) }
    var renameDraft by remember { mutableStateOf("") }
    var showChannelDetails by remember { mutableStateOf(false) }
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

    val primaryFocus = remember { FocusRequester() }
    val accountListState = rememberLazyListState()
    LaunchedEffect(accountMode) {
        delay(180)
        runCatching { primaryFocus.requestFocus() }
        accountListState.scrollToItem(0)
    }

    val writers = identity?.writers.orEmpty()
    val guestSummary = remember(firstRun.hasKeptGuestData, firstRun.hasPendingGuestImport, firstRun.accountMode) {
        model.guestDataSummary()
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        TvSectionHeader(
            title = "Account & TV Settings",
            subtitle = if (isGuest) {
                "Link this TV to your phone or adjust network and storage settings."
            } else {
                "Manage linked devices, passphrase vault, and network settings."
            },
            trailing = if (!isGuest) {
                {
                    TvFocusButton(
                        label = "Sync Now",
                        onClick = { model.syncFromAccount() },
                    )
                }
            } else {
                null
            },
        )
        LazyColumn(
            state = accountListState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            contentPadding = PaddingValues(top = 2.dp, bottom = 28.dp),
        ) {
            // Top Account Card (state-specific: Guest / Linked / Standalone)
            item {
                TvAccountStatusCard(
                    firstRun = firstRun,
                    identity = identity,
                    syncStatus = syncStatus,
                    vaultStatus = vaultStatus,
                    guestSummary = guestSummary,
                    primaryFocus = primaryFocus,
                    showChannelDetails = showChannelDetails,
                    onToggleChannelDetails = { showChannelDetails = !showChannelDetails },
                    onStartLinkCandidate = model::startLinkCandidate,
                    onOpenStartNewChannelConfirm = model::openStartNewChannelConfirm,
                    onStartAddDevice = model::startAddDevice,
                    onOpenGuestDataImport = model::openGuestDataImportFromAccount,
                )
            }

            // Vault Card (hidden in Guest mode)
            if (!isGuest) {
                item {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .tvPanel(RoundedCornerShape(18.dp))
                            .padding(20.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text("Passphrase Vault", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                                val desc = when {
                                    !vaultStatus.configured -> "Optional passphrase protection for account keys on this TV."
                                    vaultStatus.locked -> "Vault is locked (${vaultStatus.pendingCount} pending updates queued)."
                                    else -> "Vault is unlocked and syncing."
                                }
                                Text(desc, color = TvDim, fontSize = 15.sp)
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
            }

            // Linked Devices (hidden in Guest mode)
            val ownerCount = writers.count { it.role.equals("owner", ignoreCase = true) }
            if (!isGuest && writers.isNotEmpty()) {
                item {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .tvPanel(RoundedCornerShape(18.dp))
                            .padding(20.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text("Paired Devices (${writers.size})", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        writers.forEach { w ->
                            val customAlias = w.alias.takeIf { it.isNotBlank() && !it.equals("primary", ignoreCase = true) }
                            val title = customAlias ?: if (w.selfDevice) "This TV" else "Paired device (${w.key.take(6)})"
                            val canRemove = !w.selfDevice && identity?.role == "owner" &&
                                (!w.role.equals("owner", ignoreCase = true) || ownerCount > 1)
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .tvPanel(RoundedCornerShape(12.dp), TvSurface)
                                    .padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Row(
                                    Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            text = if (w.selfDevice && customAlias != null) "$title (This TV)" else title,
                                            color = TvInk,
                                            fontSize = 18.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                        Text(
                                            text = if (w.selfDevice) "This TV · Owner" else "Paired device · Owner",
                                            color = TvDim,
                                            fontSize = 15.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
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
                        .tvPanel(RoundedCornerShape(18.dp))
                        .padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    TvSectionHeader("Network & Storage")
                    val app = LocalContext.current.applicationContext as ReceiverApp
                    val keepReceiverAvailable by app.keepReceiverAvailable.collectAsState()
                    TvSwitchRow(
                        title = "Keep receiver available",
                        subtitle = "Receive casts and remote commands after you press Home. Video pauses.",
                        checked = keepReceiverAvailable,
                        onToggle = app::setKeepReceiverAvailable,
                        modifier = Modifier.semantics {
                            role = Role.Switch
                            toggleableState = ToggleableState(keepReceiverAvailable)
                        },
                    )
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
                            .tvPanel(RoundedCornerShape(14.dp), TvSurface)
                            .padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            val ceilingText = if (cacheMaxGb == 0) "Unlimited (Relay)" else "$cacheMaxGb GB"
                            Text("Cache Ceiling: $ceilingText", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                            val usedTxt = status?.let { "Using ${formatBytes(it.cachedBytes)} of ${formatBytes(it.cacheMaxBytes)}" } ?: ""
                            if (usedTxt.isNotEmpty()) Text(usedTxt, color = TvDim, fontSize = 15.sp)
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
                        .tvPanel(RoundedCornerShape(18.dp))
                        .padding(20.dp),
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
                                fontSize = 15.sp,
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
                            Text(msg, color = TvAccent, fontSize = 15.sp)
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

            item { TvAboutThisBuild() }
        }
    }
}

/** Which build this is: version, source commit, engine and build type, with a button that copies it as one line. */
@Composable
private fun TvAboutThisBuild() {
    val build = remember {
        BuildProvenance(
            versionName = BuildConfig.VERSION_NAME,
            versionCode = BuildConfig.VERSION_CODE,
            sourceCommit = BuildConfig.SOURCE_COMMIT,
            sourceModified = BuildConfig.SOURCE_MODIFIED,
            engine = BuildConfig.ENGINE,
            nativeCommit = BuildConfig.NATIVE_COMMIT,
            buildType = BuildConfig.BUILD_TYPE,
        )
    }
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(TvCard)
            .padding(18.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("About this build", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
            build.rows.forEach { (label, value) ->
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(label, color = TvDim, fontSize = 14.sp, modifier = Modifier.width(80.dp))
                    Text(value, color = TvInk, fontSize = 14.sp)
                }
            }
        }
        TvFocusButton(
            label = if (copied) "Copied" else "Copy Build Info",
            onClick = {
                context.getSystemService(ClipboardManager::class.java)
                    ?.setPrimaryClip(ClipData.newPlainText("PearTube", build.summary))
                copied = true
            },
        )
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
        subtitle = "Scan this QR code on a new device to join this TV's account.",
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
                Text("Confirm that the security code matches on both devices:", color = TvDim, fontSize = 15.sp)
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
                        Text("Pairing Code", color = TvDim, fontSize = 15.sp)
                        Text(pairStatus.code, color = TvInk, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    }
                    Text("Waiting for device to connect…", color = TvDim, fontSize = 15.sp)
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
internal fun TvAccountStatusCard(
    firstRun: TvFirstRunState,
    identity: IdentityInfo?,
    syncStatus: AccountSyncStatus,
    vaultStatus: VaultStatus,
    guestSummary: TvGuestDataSummary,
    primaryFocus: FocusRequester = remember { FocusRequester() },
    showChannelDetails: Boolean = false,
    onToggleChannelDetails: () -> Unit = {},
    onStartLinkCandidate: () -> Unit = {},
    onOpenStartNewChannelConfirm: () -> Unit = {},
    onStartAddDevice: () -> Unit = {},
    onOpenGuestDataImport: () -> Unit = {},
) {
    val accountMode = firstRun.accountMode
    val isGuest = accountMode.isGuestLike
    val isLinked = accountMode == TvAccountMode.Linked
    val isStandalone = accountMode == TvAccountMode.Standalone
    val deviceCount = identity?.writers.orEmpty().size.coerceAtLeast(1)
    val accountLabel = firstRun.accountName.ifBlank { "your phone" }

    Column(
        Modifier
            .fillMaxWidth()
            .tvPanel(RoundedCornerShape(18.dp))
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        when {
            isGuest -> {
                Text(
                    text = "This TV isn't linked",
                    color = TvInk,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    text = "Link it to see your library and history from your phone.",
                    color = TvDim,
                    fontSize = 18.sp,
                    lineHeight = 25.sp,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvFocusButton(
                        label = "Link with your phone",
                        primary = true,
                        onClick = onStartLinkCandidate,
                        modifier = Modifier.focusRequester(primaryFocus),
                    )
                    TvFocusButton(
                        label = "Start a new channel",
                        onClick = onOpenStartNewChannelConfirm,
                    )
                }
            }

            isLinked -> {
                val devicesWord = if (deviceCount == 1) "device" else "devices"
                val statusLine = when {
                    vaultStatus.configured && vaultStatus.locked ->
                        "Vault locked · unlock to sync account state"
                    syncStatus.open ->
                        "Up to date · $deviceCount $devicesWord"
                    else ->
                        "Linked · $deviceCount $devicesWord"
                }
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = "Linked to $accountLabel",
                            color = TvInk,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            text = statusLine,
                            color = TvDim,
                            fontSize = 18.sp,
                        )
                    }
                    TvBadge(
                        text = if (vaultStatus.configured && vaultStatus.locked) "Locked" else "Linked",
                        color = if (vaultStatus.configured && vaultStatus.locked) TvWarn else TvAccent,
                        background = if (vaultStatus.configured && vaultStatus.locked) TvWarnSoft else TvAccentSoft,
                        fontSize = 15.sp,
                    )
                }
                if (showChannelDetails) {
                    identity?.channel?.takeIf { it.isNotBlank() }?.let { ch ->
                        Text(
                            text = "Channel key: ${ch.take(16)}…${ch.takeLast(8)}",
                            color = TvDim,
                            fontSize = 15.sp,
                        )
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvFocusButton(
                        label = "Add Another Device",
                        primary = true,
                        onClick = onStartAddDevice,
                        modifier = Modifier.focusRequester(primaryFocus),
                    )
                    if (!identity?.channel.isNullOrBlank()) {
                        TvFocusButton(
                            label = if (showChannelDetails) "Hide Details" else "Details",
                            onClick = onToggleChannelDetails,
                        )
                    }
                }
                if (TvFirstRunLogic.shouldShowGuestImportInAccount(firstRun, guestSummary)) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .tvPanel(RoundedCornerShape(14.dp), TvSurface)
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                text = "Guest history on this TV",
                                color = TvInk,
                                fontSize = 18.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = guestSummary.nonZeroLines().joinToString(" · "),
                                color = TvDim,
                                fontSize = 15.sp,
                            )
                        }
                        TvFocusButton(
                            label = "Add to my account",
                            primary = true,
                            onClick = onOpenGuestDataImport,
                        )
                    }
                }
            }

            isStandalone -> {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = "This TV's own channel",
                            color = TvInk,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            text = "Add your phone so you don't lose this channel.",
                            color = TvDim,
                            fontSize = 18.sp,
                        )
                    }
                    TvBadge(
                        text = "This TV",
                        color = TvWarn,
                        background = TvWarnSoft,
                        fontSize = 15.sp,
                    )
                }
                if (showChannelDetails) {
                    identity?.channel?.takeIf { it.isNotBlank() }?.let { ch ->
                        Text(
                            text = "Channel key: ${ch.take(16)}…${ch.takeLast(8)}",
                            color = TvDim,
                            fontSize = 15.sp,
                        )
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvFocusButton(
                        label = "Add a phone",
                        primary = true,
                        onClick = onStartAddDevice,
                        modifier = Modifier.focusRequester(primaryFocus),
                    )
                    TvFocusButton(
                        label = "Link with your phone",
                        onClick = onStartLinkCandidate,
                    )
                    if (!identity?.channel.isNullOrBlank()) {
                        TvFocusButton(
                            label = if (showChannelDetails) "Hide Details" else "Details",
                            onClick = onToggleChannelDetails,
                        )
                    }
                }
            }
        }
    }
}
