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
import androidx.compose.ui.graphics.Color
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
        primaryFocus.tryRequestFocus()
        accountListState.scrollToItem(0)
    }

    val writers = identity?.writers.orEmpty()
    val guestSummary = remember(firstRun.hasKeptGuestData, firstRun.hasPendingGuestImport, firstRun.accountMode) {
        model.guestDataSummary()
    }

    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        TvSectionHeader(
            title = "Account & TV Settings",
            subtitle = if (isGuest) "Link this TV to your phone or adjust network and storage settings."
            else "Manage linked devices, passphrase vault, and network settings.",
            trailing = if (!isGuest) ({ TvFocusButton("Sync Now", onClick = { model.syncFromAccount() }) }) else null,
        )
        LazyColumn(
            state = accountListState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            contentPadding = PaddingValues(top = 2.dp, bottom = 28.dp),
        ) {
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

            if (!isGuest) {
                item {
                    TvCardSection(padding = 20.dp) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text("Passphrase Vault", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                                val desc = when {
                                    !vaultStatus.configured -> "Optional passphrase protection for account keys on this TV."
                                    vaultStatus.locked -> "Vault is locked (${vaultStatus.pendingCount} pending updates queued)."
                                    else -> "Vault is unlocked and syncing."
                                }
                                Text(desc, color = TvDim, fontSize = 15.sp)
                            }
                            when {
                                !vaultStatus.configured -> TvFocusButton("Set Up Passphrase", onClick = model::openVaultUnlockOverlay)
                                vaultStatus.locked -> TvFocusButton("Unlock Vault", primary = true, onClick = model::openVaultUnlockOverlay)
                                else -> TvFocusButton("Lock Vault", accent = TvWarn, onClick = model::lockVault)
                            }
                        }
                    }
                }
            }

            val ownerCount = writers.count { it.role.equals("owner", ignoreCase = true) }
            if (!isGuest && writers.isNotEmpty()) {
                item {
                    TvCardSection(padding = 20.dp, spacing = 10.dp) {
                        Text("Paired Devices (${writers.size})", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        writers.forEach { w ->
                            val customAlias = w.alias.takeIf { it.isNotBlank() && !it.equals("primary", ignoreCase = true) }
                            val title = customAlias ?: if (w.selfDevice) "This TV" else "Paired device (${w.key.take(6)})"
                            val canRemove = !w.selfDevice && identity?.role == "owner" &&
                                (!w.role.equals("owner", ignoreCase = true) || ownerCount > 1)
                            val saveRename = {
                                val clean = renameDraft.trim()
                                if (clean.isNotEmpty()) {
                                    model.renameWriter(w.key, clean)
                                    renameKey = null
                                }
                            }
                            TvCardSection(padding = 14.dp, spacing = 8.dp, cornerRadius = 12.dp, level = TvSurface) {
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            if (w.selfDevice && customAlias != null) "$title (This TV)" else title,
                                            color = TvInk,
                                            fontSize = 18.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                        Text(
                                            if (w.selfDevice) "This TV · Owner" else "Paired device · Owner",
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
                                    TvTextField(renameDraft, { renameDraft = it }, title, imeAction = ImeAction.Done, onSubmit = saveRename)
                                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                        TvFocusButton("Save", primary = true, onClick = saveRename)
                                        TvFocusButton("Cancel", onClick = { renameKey = null })
                                    }
                                }
                            }
                        }
                    }
                }
            }

            item {
                TvCardSection(padding = 20.dp) {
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
                    TvSwitchRow("LAN Discovery & Direct Cast", "Discover peers and cast devices over local Wi-Fi/Ethernet.", lanDiscovery, { lanDiscovery = it })
                    TvSwitchRow("Private 2-Hop P2P Routing", "Route P2P traffic through privacy guard relays.", privateRouting, { privateRouting = it })
                    TvSwitchRow("P2P-Only Metadata & Artwork", "Never contact clearnet metadata/artwork servers; fail closed.", p2pOnlyMeta, { p2pOnlyMeta = it })
                    TvActionListRow(
                        title = "Cache Ceiling: ${if (cacheMaxGb == 0) "Unlimited (Relay)" else "$cacheMaxGb GB"}",
                        subtitle = status?.let { "Using ${formatBytes(it.cachedBytes)} of ${formatBytes(it.cacheMaxBytes)}" }.orEmpty(),
                        cornerRadius = 14.dp,
                        padding = 14.dp,
                        titleSize = 18.sp,
                        subtitleSize = 15.sp,
                    ) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TvFocusButton("-5 GB", onClick = { cacheMaxGb = (cacheMaxGb - 5).coerceAtLeast(0) })
                            TvFocusButton("+5 GB", onClick = { cacheMaxGb = (cacheMaxGb + 5).coerceAtMost(500) })
                            TvFocusButton("Clear Cache", accent = TvWarn, onClick = model::clearCache)
                        }
                    }
                    TvFocusButton("Apply Network & Storage Settings", primary = true, onClick = {
                        model.updateNetworkSettings(lanDiscovery, privateRouting, p2pOnlyMeta, cacheMaxGb)
                    })
                }
            }

            item {
                TvCardSection(padding = 20.dp) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("Relay & Advanced Mode", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                            Text(
                                "Optionally run this TV as a full PearTube relay: answer global searches, mirror channels, and seed P2P metadata.",
                                color = TvDim,
                                fontSize = 15.sp,
                            )
                        }
                        TvFocusButton(if (showRelayAdvanced) "Hide Advanced" else "Configure Relay", onClick = { showRelayAdvanced = !showRelayAdvanced })
                    }

                    if (showRelayAdvanced) {
                        TvSwitchRow("Answer Global Searches", "Offer verified media held on this TV to other PearTube peers.", relayDraft.globalSearch, { relayDraft = relayDraft.copy(globalSearch = it) })
                        TvSwitchRow("List Followed Channels in Directory", "Publish followed channels so other peers can discover them.", relayDraft.directory, { relayDraft = relayDraft.copy(directory = it) })
                        TvSwitchRow("Mirror & Replicate Channels", "Keep followed libraries seeded in the background (${relayDraft.replicateMbps} Mbps cap).", relayDraft.replicate, { relayDraft = relayDraft.copy(replicate = it) })
                        TvSwitchRow("Seed Full P2P Metadata & Artwork", "Share posters, backdrops, and metadata graphs with other peers.", relayDraft.seedFullMetadata, { relayDraft = relayDraft.copy(seedFullMetadata = it) })
                        TvSwitchRow("Auto-Rechunk Legacy Blobs", "Convert older shared blob slots into uniform 512 KiB cores.", relayDraft.rechunk, { relayDraft = relayDraft.copy(rechunk = it) })
                        relayMessage?.let { Text(it, color = TvAccent, fontSize = 15.sp) }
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
                                            relayMessage = if (updated.restartNeeded.isEmpty()) "Relay settings applied live."
                                            else "Saved. Reconnect required for: ${updated.restartNeeded.joinToString(", ")}"
                                        }
                                        .onFailure { relayMessage = it.message ?: "Failed to update relay settings." }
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
        Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(TvCard).padding(18.dp),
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

    TvDelayedFocus(req?.requestId, target = if (req != null) approveFocus else refreshFocus)

    TvModalOverlay(
        title = "Add Another Device to This TV's Account",
        subtitle = "Scan this QR code on a new device to join this TV's account.",
        onDismiss = model::cancelAddDevice,
        maxWidth = 760.dp,
        autoFocusClose = false,
    ) {
        pairError?.let { TvBanner(text = it, isError = true) }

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
                    TvFocusButton("Approve & Link", primary = true, busy = pairBusy, onClick = { model.approvePairing(req.requestId) }, modifier = Modifier.focusRequester(approveFocus))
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
                    TvFocusButton("Refresh Status", onClick = model::refreshAccountDetails, modifier = Modifier.focusRequester(refreshFocus))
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
    val submit = {
        if (configured) model.unlockPassphraseVault(passphrase)
        else model.setupPassphraseVault(passphrase)
    }
    TvModalOverlay(
        title = if (configured) "Unlock TV Vault" else "Set Up Passphrase Vault",
        subtitle = if (configured) "Enter your passphrase to unlock account sync on this TV."
        else "Protect your account keys on this TV with a passphrase (minimum 6 characters).",
        onDismiss = model::dismissOverlay,
        maxWidth = 640.dp,
    ) {
        vaultError?.let { TvBanner(text = it, isError = true) }
        TvTextField(passphrase, { passphrase = it }, "Passphrase", secret = true, imeAction = ImeAction.Done, onSubmit = submit)
        TvFocusButton(if (configured) "Unlock" else "Enable Passphrase Vault", primary = true, busy = vaultBusy, onClick = submit)
    }
}

@Composable
private fun TvAccountStatusHeader(
    title: String,
    subtitle: String,
    badgeText: String,
    badgeColor: Color,
    badgeBg: Color,
    showChannelDetails: Boolean,
    channel: String?,
) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, color = TvInk, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            Text(subtitle, color = TvDim, fontSize = 18.sp)
        }
        TvBadge(badgeText, color = badgeColor, background = badgeBg, fontSize = 15.sp)
    }
    if (showChannelDetails) {
        channel?.takeIf { it.isNotBlank() }?.let { ch ->
            Text("Channel key: ${ch.take(16)}…${ch.takeLast(8)}", color = TvDim, fontSize = 15.sp)
        }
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
    val deviceCount = identity?.writers.orEmpty().size.coerceAtLeast(1)
    val accountLabel = firstRun.accountName.ifBlank { "your phone" }
    val hasChannel = !identity?.channel.isNullOrBlank()

    TvCardSection(padding = 20.dp, spacing = 14.dp) {
        when {
            accountMode.isGuestLike -> {
                Text("This TV isn't linked", color = TvInk, fontSize = 22.sp, fontWeight = FontWeight.Bold)
                Text("Link it to see your library and history from your phone.", color = TvDim, fontSize = 18.sp, lineHeight = 25.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvFocusButton("Link with your phone", primary = true, onClick = onStartLinkCandidate, modifier = Modifier.focusRequester(primaryFocus))
                    TvFocusButton("Start a new channel", onClick = onOpenStartNewChannelConfirm)
                }
            }

            accountMode == TvAccountMode.Linked -> {
                val devicesWord = if (deviceCount == 1) "device" else "devices"
                val locked = vaultStatus.configured && vaultStatus.locked
                val statusLine = when {
                    locked -> "Vault locked · unlock to sync account state"
                    syncStatus.open -> "Up to date · $deviceCount $devicesWord"
                    else -> "Linked · $deviceCount $devicesWord"
                }
                TvAccountStatusHeader(
                    title = "Linked to $accountLabel",
                    subtitle = statusLine,
                    badgeText = if (locked) "Locked" else "Linked",
                    badgeColor = if (locked) TvWarn else TvAccent,
                    badgeBg = if (locked) TvWarnSoft else TvAccentSoft,
                    showChannelDetails = showChannelDetails,
                    channel = identity?.channel,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvFocusButton("Add Another Device", primary = true, onClick = onStartAddDevice, modifier = Modifier.focusRequester(primaryFocus))
                    if (hasChannel) {
                        TvFocusButton(if (showChannelDetails) "Hide Details" else "Details", onClick = onToggleChannelDetails)
                    }
                }
                if (TvFirstRunLogic.shouldShowGuestImportInAccount(firstRun, guestSummary)) {
                    TvActionListRow(
                        title = "Guest history on this TV",
                        subtitle = guestSummary.nonZeroLines().joinToString(" · "),
                        cornerRadius = 14.dp,
                        padding = 14.dp,
                        titleSize = 18.sp,
                        subtitleSize = 15.sp,
                    ) {
                        TvFocusButton("Add to my account", primary = true, onClick = onOpenGuestDataImport)
                    }
                }
            }

            accountMode == TvAccountMode.Standalone -> {
                TvAccountStatusHeader(
                    title = "This TV's own channel",
                    subtitle = "Add your phone so you don't lose this channel.",
                    badgeText = "This TV",
                    badgeColor = TvWarn,
                    badgeBg = TvWarnSoft,
                    showChannelDetails = showChannelDetails,
                    channel = identity?.channel,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvFocusButton("Add a phone", primary = true, onClick = onStartAddDevice, modifier = Modifier.focusRequester(primaryFocus))
                    TvFocusButton("Link with your phone", onClick = onStartLinkCandidate)
                    if (hasChannel) {
                        TvFocusButton(if (showChannelDetails) "Hide Details" else "Details", onClick = onToggleChannelDetails)
                    }
                }
            }
        }
    }
}
