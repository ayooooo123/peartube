package com.peartube.app.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.MainActivity
import com.peartube.app.PairPendingRequest
import com.peartube.app.PendingLocalMigration
import com.peartube.app.PhoneLinkTvStep
import com.peartube.app.findFragmentActivity
import com.peartube.app.formatSasAccessible
import com.peartube.app.formatSasSpaced
import com.peartube.shared.QrCodeView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.delay
import java.util.Locale

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddDeviceSheet(
    model: AppModel,
    onClose: () -> Unit,
) {
    val pair by model.pairStatus.collectAsState()
    val busy by model.pairBusy.collectAsState()
    val pairError by model.pairError.collectAsState()
    val copyText = rememberCopyText()
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(pair.active, pair.expiresAt) {
        while (pair.active && pair.expiresAt > 0L) {
            nowMs = System.currentTimeMillis()
            if (nowMs >= pair.expiresAt) {
                model.refreshPairStatus()
                break
            }
            delay(1_000L)
        }
    }

    ModalBottomSheet(
        onDismissRequest = onClose,
        containerColor = CardBg,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                .padding(horizontal = 24.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = "Add a device",
                    color = Ink,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                CinemaIcon(CloseIcon, "Close", Ink, onClick = onClose)
            }

            pairError?.let { err ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(CardShape)
                        .background(Danger.copy(alpha = 0.14f))
                        .border(1.dp, Danger.copy(alpha = 0.45f), CardShape)
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(err, color = Ink, fontSize = 13.sp)
                    QuietActionButton(
                        text = "Try again",
                        enabled = !busy,
                        onClick = { model.startAddDevice() },
                    )
                }
            }

            val pending = pair.pendingRequest
            if (pending != null) {
                IncomingRequestCard(
                    request = pending,
                    busy = busy,
                    onApprove = { model.approvePairing(pending.requestId) },
                    onDeny = { model.denyPairing(pending.requestId) },
                )
            }

            when {
                pair.active -> {
                    val remainingSec = ((pair.expiresAt - nowMs).coerceAtLeast(0L) / 1_000L).toInt()
                    val mins = remainingSec / 60
                    val secs = remainingSec % 60
                    val countdown = String.format(Locale.ROOT, "%d:%02d", mins, secs)

                    Text(
                        text = "Scan this QR code from your new phone, tablet, or computer — or paste the invite code below. Your 12-word phrase is never placed in the QR code.",
                        color = Dim,
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                    )

                    if (pair.uri.isNotBlank()) {
                        Box(
                            modifier = Modifier.fillMaxWidth(),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(
                                modifier = Modifier
                                    .clip(CardShape)
                                    .background(Color.White)
                                    .padding(14.dp),
                            ) {
                                QrCodeView(pair.uri, Modifier.size(220.dp))
                            }
                        }
                    }

                    if (pair.code.isNotBlank()) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(CardShape)
                                .background(CardElevated)
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text("Invite code", color = Dim, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                            Text(
                                text = pair.code,
                                color = Ink,
                                fontSize = 13.sp,
                                fontFamily = FontFamily.Monospace,
                                lineHeight = 19.sp,
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                QuietActionButton(
                                    text = "Copy code",
                                    icon = CopyIcon,
                                    containerColor = CardBg,
                                    onClick = {
                                        copyText(pair.code)
                                        model.notice.value = "Copied invite code"
                                    },
                                    modifier = Modifier.weight(1f),
                                )
                                if (pair.uri.isNotBlank()) {
                                    QuietActionButton(
                                        text = "Copy link",
                                        icon = LinkIcon,
                                        containerColor = CardBg,
                                        onClick = {
                                            copyText(pair.uri)
                                            model.notice.value = "Copied pairing link"
                                        },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = if (remainingSec > 0) "Expires in $countdown" else "Session expired",
                            color = if (remainingSec in 1..60) Warn else Dim,
                            fontSize = 13.sp,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = model::cancelAddDevice, enabled = !busy) {
                            Text("Cancel invite", color = Danger)
                        }
                    }
                }
                busy -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 24.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(
                            color = Brand,
                            strokeWidth = 2.5.dp,
                            modifier = Modifier.size(22.dp),
                        )
                        Spacer(Modifier.size(12.dp))
                        Text("Creating 5-minute pairing invite…", color = Dim, fontSize = 14.sp)
                    }
                }
                pairError == null -> {
                    Text(
                        text = "No active pairing invite.",
                        color = Dim,
                        fontSize = 14.sp,
                    )
                    PrimaryBrandButton(
                        text = "Start pairing invite",
                        icon = QrCodeIcon,
                        onClick = { model.startAddDevice() },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }
}

@Composable
private fun IncomingRequestCard(
    request: PairPendingRequest,
    busy: Boolean,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardElevated)
            .border(1.5.dp, BrandRing, CardShape)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = "Approve ${request.deviceName}?",
            color = Ink,
            fontSize = 18.sp,
            fontWeight = FontWeight.SemiBold,
        )
        Text(
            text = "Check that this 4-digit code matches the code shown on ${request.deviceName}.",
            color = Dim,
            fontSize = 13.sp,
            lineHeight = 18.sp,
        )
        SasCodeBanner(code = request.sasCode)
        if (request.channelWriterKey.isNotBlank()) {
            Text(
                text = "Device key ${request.channelWriterKey.take(12)}…",
                color = Dim,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            QuietActionButton(
                text = "Deny",
                enabled = !busy,
                containerColor = CardBg,
                onClick = onDeny,
                modifier = Modifier.weight(1f),
            )
            PrimaryBrandButton(
                text = if (busy) "Approving…" else "Approve",
                icon = CheckIcon,
                enabled = !busy,
                onClick = onApprove,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LinkDeviceSheet(
    model: AppModel,
    onClose: () -> Unit,
) {
    val pair by model.pairStatus.collectAsState()
    val busy by model.pairBusy.collectAsState()
    val pairError by model.pairError.collectAsState()
    val initialCode by model.linkDeviceInitialCode.collectAsState()
    val context = LocalContext.current
    val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()

    var scanner by remember { mutableStateOf(false) }
    var inviteInput by remember(initialCode) { mutableStateOf(initialCode) }
    var showPhraseFallback by remember { mutableStateOf(false) }
    var phraseInput by remember { mutableStateOf("") }

    ModalBottomSheet(
        onDismissRequest = onClose,
        containerColor = CardBg,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        if (scanner) {
            androidx.activity.compose.BackHandler { scanner = false }
            QrScannerView(
                onScanned = { scanned ->
                    scanner = false
                    inviteInput = scanned
                    model.joinDeviceWithInvite(scanned, activity = activity)
                },
                onClose = { scanner = false },
            )
        } else {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .navigationBarsPadding()
                    .padding(horizontal = 24.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = "Link to an existing device",
                        color = Ink,
                        fontSize = 21.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f),
                    )
                    CinemaIcon(CloseIcon, "Close", Ink, onClick = onClose)
                }

                val joining = pair.joining
                if (joining != null) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(CardShape)
                            .background(CardElevated)
                            .border(1.5.dp, BrandRing, CardShape)
                            .padding(18.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            text = "Confirm this code on your other device",
                            color = Ink,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            textAlign = TextAlign.Center,
                        )
                        SasCodeBanner(code = joining.sasCode)
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            CircularProgressIndicator(
                                color = Brand,
                                strokeWidth = 2.dp,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = "Waiting for approval…",
                                color = Dim,
                                fontSize = 13.sp,
                            )
                        }
                        QuietActionButton(
                            text = "Cancel & go back",
                            containerColor = CardBg,
                            onClick = {
                                model.pairBusy.value = false
                                model.pairStatus.value = model.pairStatus.value.copy(joining = null)
                                model.pairError.value = null
                            },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                } else {
                    Text(
                        text = "On your existing PearTube device, open Settings → Account & Devices → Add a device, then scan its QR code or paste the invite code.",
                        color = Dim,
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                    )

                    PrimaryBrandButton(
                        text = "Scan QR code",
                        icon = QrCodeScannerIcon,
                        enabled = !busy,
                        onClick = { scanner = true },
                        modifier = Modifier.fillMaxWidth(),
                    )

                    OutlinedTextField(
                        value = inviteInput,
                        onValueChange = { inviteInput = it },
                        singleLine = true,
                        label = { Text("Invite code or peartube://pair/… link") },
                        placeholder = { Text("PT-XXXX-XXXX-…") },
                        keyboardOptions = KeyboardOptions(
                            capitalization = KeyboardCapitalization.None,
                            autoCorrectEnabled = false,
                            imeAction = ImeAction.Done,
                        ),
                        keyboardActions = KeyboardActions(
                            onDone = {
                                if (inviteInput.isNotBlank() && !busy) {
                                    model.joinDeviceWithInvite(inviteInput, activity = activity)
                                }
                            },
                        ),
                        shape = ControlShape,
                        colors = fieldColors(),
                        modifier = Modifier.fillMaxWidth(),
                    )

                    PrimaryLightButton(
                        text = if (busy) "Connecting…" else "Link device",
                        icon = LinkIcon,
                        enabled = inviteInput.isNotBlank() && !busy,
                        onClick = { model.joinDeviceWithInvite(inviteInput, activity = activity) },
                        modifier = Modifier.fillMaxWidth(),
                    )

                    pairError?.let { err ->
                        Text(err, color = Danger, fontSize = 13.sp)
                    }

                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)

                    TextButton(
                        onClick = { showPhraseFallback = !showPhraseFallback },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(KeyIcon, null, tint = Dim, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.size(8.dp))
                        Text(
                            text = if (showPhraseFallback) "Hide 12-word recovery phrase" else "Use 12-word recovery phrase instead",
                            color = Dim,
                            fontSize = 13.sp,
                        )
                    }

                    AnimatedVisibility(showPhraseFallback) {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text(
                                text = "Disaster recovery only — converts immediately to a device seed and is never stored on this device.",
                                color = Dim,
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                            )
                            OutlinedTextField(
                                value = phraseInput,
                                onValueChange = { phraseInput = it },
                                minLines = 3,
                                label = { Text("12- or 24-word recovery phrase") },
                                keyboardOptions = KeyboardOptions(
                                    capitalization = KeyboardCapitalization.None,
                                    autoCorrectEnabled = false,
                                ),
                                shape = ControlShape,
                                colors = fieldColors(),
                                modifier = Modifier.fillMaxWidth(),
                            )
                            QuietActionButton(
                                text = if (busy) "Linking…" else "Link with recovery phrase",
                                icon = KeyIcon,
                                enabled = phraseInput.isNotBlank() && !busy,
                                onClick = { model.linkWithRecoveryPhrase(phraseInput, activity = activity) },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun IncomingPairApprovalDialog(
    request: PairPendingRequest,
    busy: Boolean,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = { if (!busy) onDeny() },
        containerColor = CardBg,
        titleContentColor = Ink,
        textContentColor = Dim,
        title = {
            Text(
                text = "Approve ${request.deviceName}?",
                fontWeight = FontWeight.SemiBold,
                color = Ink,
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    text = "Confirm that the 4-digit check code below matches the one shown on ${request.deviceName}.",
                    color = Dim,
                    fontSize = 13.sp,
                    lineHeight = 18.sp,
                )
                SasCodeBanner(code = request.sasCode)
                if (request.channelWriterKey.isNotBlank()) {
                    Text(
                        text = "Device key ${request.channelWriterKey.take(12)}…",
                        color = Dim,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                }
            }
        },
        confirmButton = {
            PrimaryBrandButton(
                text = if (busy) "Approving…" else "Approve",
                icon = CheckIcon,
                enabled = !busy,
                onClick = onApprove,
            )
        },
        dismissButton = {
            TextButton(onClick = onDeny, enabled = !busy) {
                Text("Deny", color = Danger)
            }
        },
    )
}

/** Asked once at a link when nothing was published here. Closing it means "Not now". */
@Composable
fun AddLocalItemsDialog(onYes: () -> Unit, onNotNow: () -> Unit) {
    AlertDialog(
        onDismissRequest = onNotNow,
        containerColor = CardBg,
        titleContentColor = Ink,
        textContentColor = Dim,
        title = { Text("Add the history and follows from this device to your account?", fontWeight = FontWeight.SemiBold) },
        text = { Text("Not now: they stay on this device and are not added to the linked account.") },
        confirmButton = { TextButton(onClick = onYes) { Text("Yes", color = Ink) } },
        dismissButton = { TextButton(onClick = onNotNow) { Text("Not now", color = Dim) } },
    )
}

@Composable
fun LocalMigrationDialog(
    migration: PendingLocalMigration,
    busy: Boolean,
    onImport: () -> Unit,
    onReplace: () -> Unit,
    onCancel: () -> Unit,
) {
    val itemWord = if (migration.localEntryCount == 1) "item" else "items"
    AlertDialog(
        onDismissRequest = { if (!busy) onCancel() },
        containerColor = CardBg,
        titleContentColor = Ink,
        textContentColor = Dim,
        title = {
            Text(
                text = "Keep local channel items?",
                fontWeight = FontWeight.SemiBold,
                color = Ink,
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "This device already has ${migration.localEntryCount} locally published $itemWord in its own channel.",
                    color = Ink,
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                )
                Text(
                    text = "You can import your local items, history and follows into the linked account, or replace the local channel cleanly. Then your history and follows stay on this device only.",
                    color = Dim,
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                )
            }
        },
        confirmButton = {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PrimaryBrandButton(
                    text = if (busy) "Linking…" else "Import into linked channel",
                    enabled = !busy,
                    onClick = onImport,
                    modifier = Modifier.fillMaxWidth(),
                )
                QuietActionButton(
                    text = "Replace local channel",
                    enabled = !busy,
                    onClick = onReplace,
                    modifier = Modifier.fillMaxWidth(),
                )
                TextButton(
                    onClick = onCancel,
                    enabled = !busy,
                    modifier = Modifier.align(Alignment.End),
                ) {
                    Text("Cancel", color = Dim)
                }
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LinkTvSheet(
    model: AppModel,
    onClose: () -> Unit,
) {
    val step by model.linkTvState.collectAsState()
    val vault by model.vaultStatus.collectAsState()
    val vaultBusy by model.vaultBusy.collectAsState()
    val context = LocalContext.current
    val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()

    LaunchedEffect(vault.locked, step) {
        if (step is PhoneLinkTvStep.VaultLocked && !vault.locked) {
            model.retryLinkTvScan()
        }
    }

    ModalBottomSheet(
        onDismissRequest = onClose,
        containerColor = CardBg,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        when (val cur = step) {
            PhoneLinkTvStep.Scan -> {
                androidx.activity.compose.BackHandler { onClose() }
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .navigationBarsPadding(),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 24.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = "Link a TV",
                                color = Ink,
                                fontSize = 21.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = "Point your camera at the QR code shown on your TV.",
                                color = Dim,
                                fontSize = 13.sp,
                            )
                        }
                        CinemaIcon(CloseIcon, "Close", Ink, onClick = onClose)
                    }
                    QrScannerView(
                        onScanned = { scanned -> model.onLinkTvQrScanned(scanned) },
                        onClose = onClose,
                    )
                }
            }

            else -> {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .navigationBarsPadding()
                        .padding(horizontal = 24.dp)
                        .padding(bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = "Link a TV",
                            color = Ink,
                            fontSize = 21.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f),
                        )
                        if (cur !is PhoneLinkTvStep.Linking) {
                            CinemaIcon(CloseIcon, "Close", Ink, onClick = onClose)
                        }
                    }

                    when (cur) {
                        PhoneLinkTvStep.Connecting -> {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 24.dp),
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                CircularProgressIndicator(
                                    color = Brand,
                                    strokeWidth = 2.5.dp,
                                    modifier = Modifier.size(22.dp),
                                )
                                Spacer(Modifier.size(12.dp))
                                Text("Connecting to your TV…", color = Dim, fontSize = 14.sp)
                            }
                        }

                        is PhoneLinkTvStep.ConfirmSas -> {
                            Text(
                                text = "Does your TV show these numbers?",
                                color = Ink,
                                fontSize = 18.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            if (cur.tvName.isNotBlank()) {
                                Text(
                                    text = cur.tvName,
                                    color = Dim,
                                    fontSize = 13.sp,
                                )
                            }
                            SasCodeBanner(code = cur.sasCode)
                            PrimaryBrandButton(
                                text = "Link TV",
                                icon = CheckIcon,
                                onClick = model::approveLinkTv,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            QuietActionButton(
                                text = "Numbers don't match",
                                onClick = { model.denyLinkTv(reason = "mismatch") },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        is PhoneLinkTvStep.Linking -> {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 24.dp),
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                CircularProgressIndicator(
                                    color = Brand,
                                    strokeWidth = 2.5.dp,
                                    modifier = Modifier.size(22.dp),
                                )
                                Spacer(Modifier.size(12.dp))
                                Text(
                                    text = "Linking… keep the TV on this screen.",
                                    color = Ink,
                                    fontSize = 15.sp,
                                )
                            }
                        }

                        is PhoneLinkTvStep.Success -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(CardShape)
                                    .background(CardElevated)
                                    .border(1.dp, Accent.copy(alpha = 0.45f), CardShape)
                                    .padding(18.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = "Linked. Your TV is ready.",
                                    color = Ink,
                                    fontSize = 18.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                if (cur.tvName.isNotBlank()) {
                                    Text(
                                        text = cur.tvName,
                                        color = Dim,
                                        fontSize = 13.sp,
                                    )
                                }
                            }
                            PrimaryBrandButton(
                                text = "Done",
                                icon = CheckIcon,
                                onClick = onClose,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        PhoneLinkTvStep.VaultLocked -> {
                            Text(
                                text = "Unlock your vault to link a TV to your account.",
                                color = Ink,
                                fontSize = 15.sp,
                                lineHeight = 22.sp,
                            )
                            PrimaryBrandButton(
                                text = if (vaultBusy) "Unlocking…" else "Unlock Vault",
                                icon = LockOpenIcon,
                                enabled = !vaultBusy && activity != null,
                                onClick = { activity?.let(model::unlockVaultWithBiometrics) },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        is PhoneLinkTvStep.Error -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(CardShape)
                                    .background(Danger.copy(alpha = 0.14f))
                                    .border(1.dp, Danger.copy(alpha = 0.45f), CardShape)
                                    .padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = cur.message,
                                    color = Ink,
                                    fontSize = 14.sp,
                                    lineHeight = 20.sp,
                                )
                            }
                            if (cur.canRescan) {
                                PrimaryBrandButton(
                                    text = "Scan again",
                                    icon = QrCodeScannerIcon,
                                    onClick = model::retryLinkTvScan,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                            QuietActionButton(
                                text = "Close",
                                onClick = onClose,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        PhoneLinkTvStep.Scan -> Unit
                    }
                }
            }
        }
    }
}

@Composable
private fun SasCodeBanner(code: String) {
    val spaced = formatSasSpaced(code).ifBlank { code }
    val accessible = formatSasAccessible(code).ifBlank { code }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(ControlShape)
            .padding(vertical = 14.dp, horizontal = 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = spaced,
            color = Accent,
            fontSize = 30.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = FontFamily.Monospace,
            textAlign = TextAlign.Center,
            modifier = Modifier.semantics { contentDescription = accessible },
        )
    }
}
