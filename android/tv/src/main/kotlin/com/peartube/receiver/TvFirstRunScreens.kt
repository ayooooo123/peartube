package com.peartube.receiver

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.formatSasAccessible
import com.peartube.app.formatSasSpaced
import com.peartube.shared.QrCodeView
import kotlinx.coroutines.delay

private val TV_OVERSCAN_X = 48.dp
private val TV_OVERSCAN_Y = 27.dp

@Composable
fun TvFirstRunHost(
    step: TvFirstRunStep,
    model: TvModel,
    onExitApp: () -> Unit,
) {
    TvFirstRunHost(
        step = step,
        onLinkPhone = model::startLinkCandidate,
        onJustBrowse = model::chooseJustBrowse,
        onStartNewChannel = model::openStartNewChannelConfirm,
        onNewCode = model::startLinkCandidate,
        onExpired = model::onQrCodeExpired,
        onUnlockVault = model::openVaultUnlockOverlay,
        onCancel = model::cancelLinkCandidate,
        onMismatch = model::reportSasMismatch,
        onBackFromFinishing = model::onBackFromFinishing,
        onRenameDevice = model::renameThisTv,
        onContinue = model::continueFromLinked,
        onImportGuestData = model::importGuestData,
        onKeepGuestDataSeparate = model::keepGuestDataSeparate,
        onConfirmNewChannel = model::confirmStartNewChannel,
        onDismissNewChannel = model::dismissStartNewChannelConfirm,
        onExitApp = onExitApp,
    )
}

@Composable
internal fun TvFirstRunHost(
    step: TvFirstRunStep,
    onLinkPhone: () -> Unit = {},
    onJustBrowse: () -> Unit = {},
    onStartNewChannel: () -> Unit = {},
    onNewCode: () -> Unit = {},
    onExpired: () -> Unit = {},
    onUnlockVault: () -> Unit = {},
    onCancel: () -> Unit = {},
    onMismatch: () -> Unit = {},
    onBackFromFinishing: () -> Unit = {},
    onRenameDevice: (String) -> Unit = {},
    onContinue: () -> Unit = {},
    onImportGuestData: () -> Unit = {},
    onKeepGuestDataSeparate: () -> Unit = {},
    onConfirmNewChannel: () -> Unit = {},
    onDismissNewChannel: () -> Unit = {},
    onExitApp: () -> Unit = {},
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(TvBg)
            .padding(horizontal = TV_OVERSCAN_X, vertical = TV_OVERSCAN_Y),
    ) {
        when (step) {
            TvFirstRunStep.Welcome -> TvWelcomeScreen(
                onLinkPhone = onLinkPhone,
                onJustBrowse = onJustBrowse,
                onStartNewChannel = onStartNewChannel,
                onExitApp = onExitApp,
            )
            is TvFirstRunStep.ShowQr -> TvLinkQrScreen(
                step = step,
                onNewCode = onNewCode,
                onExpired = onExpired,
                onUnlockVault = onUnlockVault,
                onCancel = onCancel,
            )
            is TvFirstRunStep.CheckSas -> TvLinkSasScreen(
                step = step,
                onMismatch = onMismatch,
                onTryAgain = onNewCode,
                onCancel = onCancel,
            )
            is TvFirstRunStep.Finishing -> TvLinkFinishingScreen(
                step = step,
                onBackPressed = onBackFromFinishing,
                onTryAgain = onNewCode,
                onBackToBrowsing = onCancel,
            )
            is TvFirstRunStep.Linked -> TvLinkSuccessScreen(
                step = step,
                onRenameDevice = onRenameDevice,
                onContinue = onContinue,
            )
            is TvFirstRunStep.GuestDataPrompt -> TvGuestDataImportScreen(
                step = step,
                onImport = onImportGuestData,
                onKeepSeparate = onKeepGuestDataSeparate,
            )
            is TvFirstRunStep.ConfirmNewChannel -> TvStartNewChannelScreen(
                step = step,
                onConfirm = onConfirmNewChannel,
                onBack = onDismissNewChannel,
            )
        }
    }
}

/**
 * S1 Welcome — shown on every launch while `accountMode == unset`.
 * Back or Menu leaves the app without saving any choice.
 */
@Composable
private fun TvWelcomeScreen(
    onLinkPhone: () -> Unit,
    onJustBrowse: () -> Unit,
    onStartNewChannel: () -> Unit,
    onExitApp: () -> Unit,
) {
    val firstCardFocus = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        delay(80)
        runCatching { firstCardFocus.requestFocus() }
    }
    BackHandler(enabled = true) { onExitApp() }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .onPreviewKeyEvent { ev ->
                if (ev.type == KeyEventType.KeyDown && ev.nativeKeyEvent.keyCode == KeyEvent.KEYCODE_MENU) {
                    onExitApp()
                    true
                } else {
                    false
                }
            },
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.Start,
    ) {
        Text(
            text = "Welcome to PearTube",
            color = TvInk,
            fontSize = 36.sp,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(10.dp))
        Text(
            text = "Watch on this TV. Link it to your phone to bring your library with you.",
            color = TvDim,
            fontSize = 18.sp,
            lineHeight = 26.sp,
            modifier = Modifier.widthIn(max = 760.dp),
        )
        Spacer(Modifier.height(36.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            TvWelcomeOptionCard(
                title = "Link with your phone",
                description = "Scan a code with the PearTube app on your phone.",
                emphasis = TvCardEmphasis.Primary,
                onClick = onLinkPhone,
                modifier = Modifier
                    .weight(1f)
                    .focusRequester(firstCardFocus),
            )
            TvWelcomeOptionCard(
                title = "Just browse",
                description = "Start watching now. You can link this TV later.",
                emphasis = TvCardEmphasis.Standard,
                onClick = onJustBrowse,
                modifier = Modifier.weight(1f),
            )
            TvWelcomeOptionCard(
                title = "Start a new channel",
                description = "Give this TV its own channel. Choose this only if you don't use PearTube on a phone.",
                emphasis = TvCardEmphasis.Quiet,
                onClick = onStartNewChannel,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

private enum class TvCardEmphasis { Primary, Standard, Quiet }

@Composable
private fun TvWelcomeOptionCard(
    title: String,
    description: String,
    emphasis: TvCardEmphasis,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var focused by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(18.dp)
    val bg = when {
        focused -> TvPearl
        emphasis == TvCardEmphasis.Primary -> TvBrandSoft
        emphasis == TvCardEmphasis.Standard -> TvCardElevated
        else -> TvSurface
    }
    val borderColor = when {
        focused -> TvWhite
        emphasis == TvCardEmphasis.Primary -> TvBrand
        else -> TvLine
    }
    val titleColor = when {
        focused -> TvPearlInk
        emphasis == TvCardEmphasis.Quiet -> TvInk.copy(alpha = 0.88f)
        else -> TvInk
    }
    val descColor = when {
        focused -> TvPearlInk.copy(alpha = 0.80f)
        else -> TvDim
    }
    Column(
        modifier = modifier
            .height(210.dp)
            .graphicsLayer {
                val scale = if (focused) 1.03f else 1f
                scaleX = scale
                scaleY = scale
            }
            .clip(shape)
            .background(bg)
            .border(if (focused) 2.5.dp else 1.5.dp, borderColor, shape)
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(24.dp),
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = title,
            color = titleColor,
            fontSize = 22.sp,
            fontWeight = FontWeight.Bold,
            lineHeight = 28.sp,
        )
        Text(
            text = description,
            color = descColor,
            fontSize = 18.sp,
            lineHeight = 25.sp,
        )
    }
}

/**
 * S2 Link — show the QR code (QR-ONLY, no short code).
 */
@Composable
private fun TvLinkQrScreen(
    step: TvFirstRunStep.ShowQr,
    onNewCode: () -> Unit,
    onExpired: () -> Unit,
    onUnlockVault: () -> Unit,
    onCancel: () -> Unit,
) {
    val primaryFocus = remember { FocusRequester() }
    var nowMs by remember(step.sessionId, step.expiresAtMs) { mutableLongStateOf(System.currentTimeMillis()) }
    var liveAnnouncement by remember(step.sessionId) { mutableStateOf("") }
    var announcedOneMin by remember(step.sessionId) { mutableStateOf(false) }
    var announcedThirtySec by remember(step.sessionId) { mutableStateOf(false) }

    BackHandler(enabled = true) { onCancel() }

    LaunchedEffect(step.subState, step.sessionId) {
        delay(80)
        runCatching { primaryFocus.requestFocus() }
    }

    LaunchedEffect(step.subState, step.expiresAtMs, step.sessionId) {
        if (step.subState != TvLinkQrSubState.Waiting || step.expiresAtMs <= 0L) return@LaunchedEffect
        while (true) {
            nowMs = System.currentTimeMillis()
            val remainingSec = ((step.expiresAtMs - nowMs).coerceAtLeast(0L) / 1_000L).toInt()
            if (remainingSec <= 0) {
                onExpired()
                break
            }
            if (!announcedOneMin && remainingSec <= TvFirstRunLogic.QR_ANNOUNCE_ONE_MIN_SEC &&
                remainingSec > TvFirstRunLogic.QR_ANNOUNCE_THIRTY_SEC
            ) {
                announcedOneMin = true
                liveAnnouncement = "Code works for 1 minute."
            } else if (!announcedThirtySec && remainingSec <= TvFirstRunLogic.QR_ANNOUNCE_THIRTY_SEC) {
                announcedThirtySec = true
                liveAnnouncement = "Code works for 30 seconds."
            }
            delay(500L)
        }
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            text = "Link with your phone",
            color = TvInk,
            fontSize = 32.sp,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(28.dp))

        when (step.subState) {
            TvLinkQrSubState.Preparing -> {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    CircularProgressIndicator(
                        color = TvBrand,
                        strokeWidth = 3.dp,
                        modifier = Modifier.size(30.dp),
                    )
                    Text(
                        text = "Getting a code ready…",
                        color = TvInk,
                        fontSize = 20.sp,
                    )
                }
                Spacer(Modifier.height(28.dp))
                TvFocusButton(
                    label = "Cancel",
                    onClick = onCancel,
                    modifier = Modifier.focusRequester(primaryFocus),
                )
            }

            TvLinkQrSubState.Waiting -> {
                val remainingSec = if (step.expiresAtMs > 0L) {
                    ((step.expiresAtMs - nowMs).coerceAtLeast(0L) / 1_000L).toInt()
                } else {
                    0
                }
                val countdownText = TvFirstRunLogic.formatCountdown(remainingSec)
                val isWarning = remainingSec in 1..TvFirstRunLogic.QR_WARNING_THRESHOLD_SEC

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(48.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(368.dp)
                            .clip(RoundedCornerShape(18.dp))
                            .background(TvWhite)
                            .focusProperties { canFocus = false }
                            .semantics {
                                contentDescription = "QR code to link this TV with your phone"
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        QrCodeView(
                            data = step.qrPayload,
                            modifier = Modifier
                                .size(360.dp)
                                .focusProperties { canFocus = false },
                        )
                    }

                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        Text(
                            text = "1. Open PearTube on your phone.",
                            color = TvInk,
                            fontSize = 18.sp,
                            lineHeight = 26.sp,
                        )
                        Text(
                            text = "2. Go to Settings → Linked Devices → Link a TV.",
                            color = TvInk,
                            fontSize = 18.sp,
                            lineHeight = 26.sp,
                        )
                        Text(
                            text = "3. Scan this code.",
                            color = TvInk,
                            fontSize = 18.sp,
                            lineHeight = 26.sp,
                        )
                        Spacer(Modifier.height(8.dp))
                        Text(
                            text = "Code works for $countdownText",
                            color = if (isWarning) TvWarn else TvDim,
                            fontSize = 18.sp,
                            fontWeight = if (isWarning) FontWeight.Bold else FontWeight.Medium,
                        )
                        if (liveAnnouncement.isNotEmpty()) {
                            Box(
                                modifier = Modifier
                                    .size(1.dp)
                                    .semantics {
                                        liveRegion = LiveRegionMode.Polite
                                        contentDescription = liveAnnouncement
                                    },
                            )
                        }
                        Spacer(Modifier.height(12.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                            TvFocusButton(
                                label = "New code",
                                primary = true,
                                onClick = onNewCode,
                                modifier = Modifier.focusRequester(primaryFocus),
                            )
                            TvFocusButton(
                                label = "Cancel",
                                onClick = onCancel,
                            )
                        }
                    }
                }
            }

            TvLinkQrSubState.Expired -> {
                Text(
                    text = "This code has expired.",
                    color = TvWarn,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.height(24.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    TvFocusButton(
                        label = "New code",
                        primary = true,
                        onClick = onNewCode,
                        modifier = Modifier.focusRequester(primaryFocus),
                    )
                    TvFocusButton(
                        label = "Cancel",
                        onClick = onCancel,
                    )
                }
            }

            TvLinkQrSubState.NoNetwork -> {
                Text(
                    text = "This TV can't make a code right now. Check its internet connection.",
                    color = TvInk,
                    fontSize = 20.sp,
                    lineHeight = 28.sp,
                    modifier = Modifier.widthIn(max = 720.dp),
                )
                Spacer(Modifier.height(24.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    TvFocusButton(
                        label = "Try again",
                        primary = true,
                        onClick = onNewCode,
                        modifier = Modifier.focusRequester(primaryFocus),
                    )
                    TvFocusButton(
                        label = "Cancel",
                        onClick = onCancel,
                    )
                }
            }

            TvLinkQrSubState.VaultLocked -> {
                Text(
                    text = "Unlock this TV's vault before linking with your phone.",
                    color = TvInk,
                    fontSize = 20.sp,
                    lineHeight = 28.sp,
                )
                Spacer(Modifier.height(24.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    TvFocusButton(
                        label = "Unlock Vault",
                        primary = true,
                        onClick = onUnlockVault,
                        modifier = Modifier.focusRequester(primaryFocus),
                    )
                    TvFocusButton(
                        label = "Cancel",
                        onClick = onCancel,
                    )
                }
            }

            TvLinkQrSubState.UnsupportedEngine -> {
                Text(
                    text = "Update PearTube on this TV to link with your phone.",
                    color = TvInk,
                    fontSize = 20.sp,
                    lineHeight = 28.sp,
                    modifier = Modifier.widthIn(max = 720.dp),
                )
                Spacer(Modifier.height(24.dp))
                TvFocusButton(
                    label = "Cancel",
                    primary = true,
                    onClick = onCancel,
                    modifier = Modifier.focusRequester(primaryFocus),
                )
            }
        }
    }
}

/**
 * S3 Check the numbers — phone-only SAS approval.
 */
@Composable
private fun TvLinkSasScreen(
    step: TvFirstRunStep.CheckSas,
    onMismatch: () -> Unit,
    onTryAgain: () -> Unit,
    onCancel: () -> Unit,
) {
    val initialFocus = remember { FocusRequester() }
    BackHandler(enabled = true) { onCancel() }

    LaunchedEffect(step.failure, step.sasCode) {
        delay(80)
        runCatching { initialFocus.requestFocus() }
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.Start,
    ) {
        Text(
            text = "Check the numbers",
            color = TvInk,
            fontSize = 32.sp,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(24.dp))

        when (step.failure) {
            TvSasFailure.None -> {
                val spaced = formatSasSpaced(step.sasCode)
                val accessible = formatSasAccessible(step.sasCode)
                if (spaced.isNotEmpty()) {
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(18.dp))
                            .background(TvSurface)
                            .border(1.5.dp, TvLine, RoundedCornerShape(18.dp))
                            .padding(horizontal = 36.dp, vertical = 20.dp),
                    ) {
                        Text(
                            text = spaced,
                            color = TvInk,
                            fontSize = 96.sp,
                            fontWeight = FontWeight.Bold,
                            fontFamily = FontFamily.Monospace,
                            letterSpacing = 12.sp,
                            modifier = Modifier.semantics {
                                contentDescription = accessible
                            },
                        )
                    }
                    Spacer(Modifier.height(24.dp))
                }
                Text(
                    text = "Your phone shows 4 numbers too. If they match, tap Link on your phone.",
                    color = TvInk,
                    fontSize = 18.sp,
                    lineHeight = 26.sp,
                    modifier = Modifier.widthIn(max = 760.dp),
                )
                if (step.phoneName.isNotBlank()) {
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Phone: ${step.phoneName}",
                        color = TvDim,
                        fontSize = 18.sp,
                    )
                }
                Spacer(Modifier.height(18.dp))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    CircularProgressIndicator(
                        color = TvBrand,
                        strokeWidth = 2.5.dp,
                        modifier = Modifier.size(22.dp),
                    )
                    Text(
                        text = "Waiting for your phone…",
                        color = TvDim,
                        fontSize = 18.sp,
                    )
                }
                Spacer(Modifier.height(28.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    TvFocusButton(
                        label = "Numbers don't match",
                        accent = TvDanger,
                        onClick = onMismatch,
                    )
                    TvFocusButton(
                        label = "Cancel",
                        onClick = onCancel,
                        modifier = Modifier.focusRequester(initialFocus),
                    )
                }
            }

            TvSasFailure.Mismatch -> {
                Text(
                    text = "Linking stopped. Nothing changed on this TV. If this keeps happening, make sure only your phone is scanning.",
                    color = TvInk,
                    fontSize = 20.sp,
                    lineHeight = 28.sp,
                    modifier = Modifier.widthIn(max = 760.dp),
                )
                Spacer(Modifier.height(24.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    TvFocusButton(
                        label = "Try again",
                        primary = true,
                        onClick = onTryAgain,
                        modifier = Modifier.focusRequester(initialFocus),
                    )
                    TvFocusButton(
                        label = "Back",
                        onClick = onCancel,
                    )
                }
            }

            TvSasFailure.Denied -> {
                Text(
                    text = "Your phone didn't approve the link. Nothing changed on this TV.",
                    color = TvInk,
                    fontSize = 20.sp,
                    lineHeight = 28.sp,
                    modifier = Modifier.widthIn(max = 760.dp),
                )
                Spacer(Modifier.height(24.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    TvFocusButton(
                        label = "Try again",
                        primary = true,
                        onClick = onTryAgain,
                        modifier = Modifier.focusRequester(initialFocus),
                    )
                    TvFocusButton(
                        label = "Back",
                        onClick = onCancel,
                    )
                }
            }
        }
    }
}

/**
 * S4 Finishing — 3-step checklist (`Connecting to your account` -> `Checking your channel` -> `Loading your library`).
 * No buttons while in progress; Back shows a wait note without cancelling.
 */
@Composable
private fun TvLinkFinishingScreen(
    step: TvFirstRunStep.Finishing,
    onBackPressed: () -> Unit,
    onTryAgain: () -> Unit,
    onBackToBrowsing: () -> Unit,
) {
    val retryFocus = remember { FocusRequester() }
    BackHandler(enabled = true) { onBackPressed() }

    LaunchedEffect(step.failure) {
        if (step.failure != null) {
            delay(80)
            runCatching { retryFocus.requestFocus() }
        }
    }

    val lastCompletedAnnouncement = remember(step.completedStages) {
        TvLinkingFinishStage.entries
            .lastOrNull { it in step.completedStages }
            ?.let { "${it.label} complete" }
            .orEmpty()
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.Start,
    ) {
        Text(
            text = "Linking this TV",
            color = TvInk,
            fontSize = 32.sp,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(24.dp))

        if (step.failure != null) {
            Text(
                text = step.failure.userMessage,
                color = TvInk,
                fontSize = 20.sp,
                lineHeight = 28.sp,
                modifier = Modifier.widthIn(max = 760.dp),
            )
            Spacer(Modifier.height(24.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                TvFocusButton(
                    label = "Try again",
                    primary = true,
                    onClick = onTryAgain,
                    modifier = Modifier.focusRequester(retryFocus),
                )
                TvFocusButton(
                    label = "Back to browsing",
                    onClick = onBackToBrowsing,
                )
            }
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                TvLinkingFinishStage.entries.forEach { item ->
                    val done = item in step.completedStages
                    val active = !done && step.stage == item
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        Box(
                            modifier = Modifier.size(26.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            when {
                                done -> Text(
                                    text = "✓",
                                    color = TvAccent,
                                    fontSize = 20.sp,
                                    fontWeight = FontWeight.Bold,
                                )
                                active -> CircularProgressIndicator(
                                    color = TvBrand,
                                    strokeWidth = 2.5.dp,
                                    modifier = Modifier.size(22.dp),
                                )
                                else -> Text(
                                    text = "○",
                                    color = TvDim,
                                    fontSize = 20.sp,
                                )
                            }
                        }
                        Text(
                            text = item.label,
                            color = when {
                                done -> TvAccent
                                active -> TvInk
                                else -> TvDim
                            },
                            fontSize = 18.sp,
                            fontWeight = if (active || done) FontWeight.SemiBold else FontWeight.Normal,
                        )
                    }
                }
            }
            if (lastCompletedAnnouncement.isNotEmpty()) {
                Box(
                    modifier = Modifier
                        .size(1.dp)
                        .semantics {
                            liveRegion = LiveRegionMode.Polite
                            contentDescription = lastCompletedAnnouncement
                        },
                )
            }
            step.backWaitNote?.let { note ->
                Spacer(Modifier.height(24.dp))
                Text(
                    text = note,
                    color = TvDim,
                    fontSize = 18.sp,
                )
            }
        }
    }
}

/**
 * S5 Linked — confirmation with optional TV rename and Continue button.
 */
@Composable
private fun TvLinkSuccessScreen(
    step: TvFirstRunStep.Linked,
    onRenameDevice: (String) -> Unit,
    onContinue: () -> Unit,
) {
    val continueFocus = remember { FocusRequester() }
    var renaming by remember { mutableStateOf(false) }
    var draftName by remember(step.deviceName) { mutableStateOf(step.deviceName) }

    BackHandler(enabled = true) {
        if (renaming) renaming = false else onContinue()
    }

    LaunchedEffect(renaming) {
        if (!renaming) {
            delay(80)
            runCatching { continueFocus.requestFocus() }
        }
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.Start,
    ) {
        Text(
            text = "This TV is linked",
            color = TvInk,
            fontSize = 32.sp,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(14.dp))
        Text(
            text = "Your library, history, and channels from ${step.accountName} are now on this TV.",
            color = TvDim,
            fontSize = 18.sp,
            lineHeight = 26.sp,
            modifier = Modifier.widthIn(max = 760.dp),
        )
        Spacer(Modifier.height(24.dp))

        if (renaming) {
            Column(
                modifier = Modifier.widthIn(max = 520.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TvTextField(
                    value = draftName,
                    onValueChange = { draftName = it },
                    placeholder = "TV name",
                    imeAction = ImeAction.Done,
                    onSubmit = {
                        val clean = draftName.trim()
                        if (clean.isNotEmpty()) {
                            onRenameDevice(clean)
                            renaming = false
                        }
                    },
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvFocusButton(
                        label = "Save",
                        primary = true,
                        onClick = {
                            val clean = draftName.trim()
                            if (clean.isNotEmpty()) {
                                onRenameDevice(clean)
                                renaming = false
                            }
                        },
                    )
                    TvFocusButton(
                        label = "Cancel",
                        onClick = { renaming = false },
                    )
                }
            }
        } else {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Text(
                    text = "Device name: ${step.deviceName}",
                    color = TvInk,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Medium,
                )
                TvFocusButton(
                    label = "Rename",
                    onClick = { renaming = true },
                )
            }
            Spacer(Modifier.height(28.dp))
            TvFocusButton(
                label = "Continue",
                primary = true,
                onClick = onContinue,
                modifier = Modifier.focusRequester(continueFocus),
            )
        }
    }
}

/**
 * S6 Bring over guest data? — strictly non-destructive (no Replace option).
 * Initial focus and Back both map to Keep separate.
 */
@Composable
private fun TvGuestDataImportScreen(
    step: TvFirstRunStep.GuestDataPrompt,
    onImport: () -> Unit,
    onKeepSeparate: () -> Unit,
) {
    val keepSeparateFocus = remember { FocusRequester() }
    val tryAgainFocus = remember { FocusRequester() }
    BackHandler(enabled = !step.busy) { onKeepSeparate() }

    LaunchedEffect(step.error) {
        delay(80)
        if (step.error != null) {
            runCatching { tryAgainFocus.requestFocus() }
        } else {
            runCatching { keepSeparateFocus.requestFocus() }
        }
    }

    val lines = remember(step.summary) { step.summary.nonZeroLines() }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.Start,
    ) {
        Text(
            text = "Bring over what you watched?",
            color = TvInk,
            fontSize = 32.sp,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(16.dp))

        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            lines.forEach { line ->
                Text(
                    text = "• $line",
                    color = TvInk,
                    fontSize = 18.sp,
                    lineHeight = 26.sp,
                )
            }
        }

        step.error?.let { err ->
            Spacer(Modifier.height(20.dp))
            Text(
                text = err,
                color = TvDanger,
                fontSize = 18.sp,
                lineHeight = 26.sp,
            )
        }

        Spacer(Modifier.height(28.dp))
        Row(
            modifier = Modifier.widthIn(max = 840.dp),
            horizontalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TvFocusButton(
                    label = if (step.error != null) "Try again" else "Add to my account",
                    primary = step.error != null,
                    busy = step.busy,
                    onClick = onImport,
                    modifier = if (step.error != null) Modifier.focusRequester(tryAgainFocus) else Modifier,
                )
                Text(
                    text = "These will show on all your linked devices.",
                    color = TvDim,
                    fontSize = 15.sp,
                    lineHeight = 22.sp,
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TvFocusButton(
                    label = "Keep separate",
                    primary = step.error == null,
                    enabled = !step.busy,
                    onClick = onKeepSeparate,
                    modifier = Modifier.focusRequester(keepSeparateFocus),
                )
                Text(
                    text = "They stay on this TV only. You can add them later in Account.",
                    color = TvDim,
                    fontSize = 15.sp,
                    lineHeight = 22.sp,
                )
            }
        }
    }
}

/**
 * S8 Start a new channel — explicit confirmation before creating a standalone TV channel.
 */
@Composable
private fun TvStartNewChannelScreen(
    step: TvFirstRunStep.ConfirmNewChannel,
    onConfirm: () -> Unit,
    onBack: () -> Unit,
) {
    val startFocus = remember { FocusRequester() }
    BackHandler(enabled = !step.busy) { onBack() }

    LaunchedEffect(Unit) {
        delay(80)
        runCatching { startFocus.requestFocus() }
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.Start,
    ) {
        Text(
            text = "Start a new channel on this TV?",
            color = TvInk,
            fontSize = 32.sp,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(14.dp))
        Text(
            text = "This TV gets its own channel and library. It won't share anything with your phone. To use your phone's account, choose Link with your phone instead.",
            color = TvDim,
            fontSize = 18.sp,
            lineHeight = 26.sp,
            modifier = Modifier.widthIn(max = 760.dp),
        )
        step.error?.let { err ->
            Spacer(Modifier.height(16.dp))
            Text(
                text = err,
                color = TvDanger,
                fontSize = 18.sp,
            )
        }
        Spacer(Modifier.height(28.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            TvFocusButton(
                label = "Start channel",
                primary = true,
                busy = step.busy,
                onClick = onConfirm,
                modifier = Modifier.focusRequester(startFocus),
            )
            TvFocusButton(
                label = "Back",
                enabled = !step.busy,
                onClick = onBack,
            )
        }
    }
}

/**
 * S7 Inline guest gate for channel-only actions (no error toast).
 */
@Composable
fun TvGuestChannelGate(
    onLinkTv: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(14.dp))
            .background(TvSurface)
            .border(1.dp, TvLine, RoundedCornerShape(14.dp))
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(
            text = "Link this TV or start a channel to use this.",
            color = TvInk,
            fontSize = 16.sp,
            modifier = Modifier.weight(1f, fill = false),
        )
        TvFocusButton(
            label = "Link TV",
            primary = true,
            onClick = onLinkTv,
        )
    }
}
