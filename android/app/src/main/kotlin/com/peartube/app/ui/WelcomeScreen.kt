package com.peartube.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.DEVICE_HAS_CHANNEL_TEXT
import com.peartube.app.MainActivity
import com.peartube.app.RecoveryPhraseDraft
import com.peartube.app.findFragmentActivity

@Composable
fun WelcomeScreen(model: AppModel) {
    val phraseDraft by model.onboardingPhrase.collectAsState()
    val busy by model.onboardingBusy.collectAsState()
    val onboardingError by model.onboardingError.collectAsState()
    val hasChannel by model.onboardingHasChannel.collectAsState()

    val draft = phraseDraft
    if (draft != null) {
        SaveRecoveryPhraseView(
            draft = draft,
            busy = busy,
            error = onboardingError,
            onCopy = { model.notice.value = "Copied 12-word recovery phrase" },
            onBack = model::cancelNewChannelPhrase,
            onConfirm = { activity -> model.confirmNewChannelPhraseAndStart(activity) },
        )
        return
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg)
            .statusBarsPadding()
            .navigationBarsPadding()
            .padding(horizontal = 24.dp, vertical = 32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Spacer(Modifier.height(12.dp))

        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            PearlOrb(size = 64.dp)

            Text(
                text = "Welcome to PearTube",
                color = Ink,
                fontSize = 28.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.6).sp,
                textAlign = TextAlign.Center,
            )

            Text(
                text = "Stream music and video directly peer-to-peer, with your channels and watch progress synced privately across all your devices.",
                color = Dim,
                fontSize = 15.sp,
                lineHeight = 22.sp,
                textAlign = TextAlign.Center,
            )
        }

        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            onboardingError?.let { err ->
                Text(
                    text = err,
                    color = Danger,
                    fontSize = 13.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            if (hasChannel) {
                Text(
                    text = DEVICE_HAS_CHANNEL_TEXT,
                    color = Ink,
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth(),
                )
                HeroPrimaryButton(
                    text = "Continue with this channel",
                    icon = CheckIcon,
                    enabled = !busy,
                    shape = ControlShape,
                    onClick = model::continueWithSavedChannel,
                    modifier = Modifier.fillMaxWidth().height(48.dp),
                )
                QuietActionButton(
                    text = if (busy) "Generating recovery phrase…" else "Make a new channel instead",
                    icon = AddIcon,
                    enabled = !busy,
                    onClick = { model.beginNewChannelOnboarding(replaceAccount = true) },
                    modifier = Modifier.fillMaxWidth(),
                )
            } else {
                HeroPrimaryButton(
                    text = if (busy) "Generating recovery phrase…" else "Start a new channel",
                    icon = AddIcon,
                    enabled = !busy,
                    shape = ControlShape,
                    onClick = { model.beginNewChannelOnboarding() },
                    modifier = Modifier.fillMaxWidth().height(48.dp),
                )
            }

            QuietActionButton(
                text = "Link to an existing device",
                icon = QrCodeScannerIcon,
                enabled = !busy,
                onClick = { model.openLinkDeviceSheet() },
                modifier = Modifier.fillMaxWidth(),
            )

            Spacer(Modifier.height(4.dp))

            Text(
                text = "Your account keys stay private on your devices. No servers or sign-ups required.",
                color = Dim,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun SaveRecoveryPhraseView(
    draft: RecoveryPhraseDraft,
    busy: Boolean,
    error: String?,
    onCopy: () -> Unit,
    onBack: () -> Unit,
    onConfirm: (androidx.fragment.app.FragmentActivity?) -> Unit,
) {
    val words = remember(draft.mnemonic) { draft.words }
    var confirmed by remember(draft.mnemonic) { mutableStateOf(false) }
    val copyText = rememberCopyText()
    val context = LocalContext.current

    BackHandler(enabled = true) { onBack() }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg)
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .cardSurface(CircleShape)
                    .semantics { contentDescription = "Back" }
                    .clickable(onClick = onBack),
                contentAlignment = Alignment.Center,
            ) {
                Icon(BackIcon, null, tint = Ink, modifier = Modifier.size(19.dp))
            }
            Text(
                text = "Save your 12-word recovery phrase",
                color = Ink,
                fontSize = 21.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.4).sp,
                modifier = Modifier.weight(1f),
            )
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(CardShape)
                .background(Warn.copy(alpha = 0.14f))
                .border(1.dp, Warn.copy(alpha = 0.45f), CardShape)
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = KeyIcon,
                contentDescription = null,
                tint = Warn,
                modifier = Modifier.padding(top = 2.dp).size(18.dp),
            )
            Text(
                text = "Shown once only — write it down now; PearTube never stores these words",
                color = Ink,
                fontSize = 13.5.sp,
                lineHeight = 19.sp,
                fontWeight = FontWeight.Medium,
            )
        }

        // Numbered 12-word 2x6 grid
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .cardSurface(CardShape, CardBg)
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val rowCount = (words.size + 1) / 2
            for (row in 0 until rowCount) {
                val leftIndex = row
                val rightIndex = row + rowCount
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    PhraseWordCell(
                        index = leftIndex + 1,
                        word = words.getOrElse(leftIndex) { "" },
                        modifier = Modifier.weight(1f),
                    )
                    if (rightIndex < words.size) {
                        PhraseWordCell(
                            index = rightIndex + 1,
                            word = words[rightIndex],
                            modifier = Modifier.weight(1f),
                        )
                    } else {
                        Spacer(Modifier.weight(1f))
                    }
                }
            }
        }

        QuietActionButton(
            text = "Copy recovery phrase",
            icon = CopyIcon,
            enabled = !busy && draft.mnemonic.isNotBlank(),
            onClick = {
                copyText(draft.mnemonic)
                onCopy()
            },
            modifier = Modifier.fillMaxWidth(),
        )

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .cardSurface(ControlShape)
                .then(
                    if (confirmed) Modifier.border(0.75.dp, BrandRing.copy(alpha = 0.6f), ControlShape)
                    else Modifier,
                )
                .toggleable(
                    value = confirmed,
                    enabled = !busy,
                    role = Role.Checkbox,
                    onValueChange = { confirmed = it },
                )
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Checkbox(
                checked = confirmed,
                onCheckedChange = null,
                enabled = !busy,
                colors = CheckboxDefaults.colors(
                    checkedColor = Brand,
                    uncheckedColor = Dim,
                    checkmarkColor = BrandOn,
                ),
            )
            Text(
                text = "I wrote down my 12-word recovery phrase",
                color = Ink,
                fontSize = 13.5.sp,
                lineHeight = 19.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.weight(1f),
            )
        }

        error?.let { err ->
            Text(
                text = err,
                color = Danger,
                fontSize = 13.sp,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        Spacer(Modifier.height(4.dp))

        PrimaryBrandButton(
            text = if (busy) "Creating channel…" else "Create channel",
            icon = CheckIcon,
            enabled = confirmed && !busy,
            onClick = {
                val activity = context.findFragmentActivity() ?: MainActivity.currentActivity()
                onConfirm(activity)
            },
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun PhraseWordCell(
    index: Int,
    word: String,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .cardSurface(ControlShape)
            .padding(horizontal = 10.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = "$index.",
            color = Dim,
            fontSize = 12.sp,
            fontFamily = FontFamily.Monospace,
            modifier = Modifier.width(22.dp),
        )
        Text(
            text = word,
            color = Ink,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            fontFamily = FontFamily.Monospace,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
fun VaultLockScreen(
    busy: Boolean,
    pendingCount: Int,
    playbackActive: Boolean,
    vaultError: String?,
    onUnlock: () -> Unit,
) {
    // Consume Back while locked so nothing behind the lock gate can be dismissed or navigated.
    BackHandler(enabled = true) {}

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg)
            .statusBarsPadding()
            .navigationBarsPadding()
            .padding(horizontal = 28.dp, vertical = 36.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Spacer(Modifier.height(16.dp))

        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(76.dp)
                    .clip(CircleShape)
                    .background(Brand.copy(alpha = 0.16f))
                    .border(1.5.dp, BrandRing.copy(alpha = 0.55f), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = LockIcon,
                    contentDescription = null,
                    tint = BrandRing,
                    modifier = Modifier.size(34.dp),
                )
            }

            Text(
                text = "PearTube is locked",
                color = Ink,
                fontSize = 26.sp,
                fontWeight = FontWeight.Bold,
                textAlign = TextAlign.Center,
            )

            Text(
                text = "Your account keys are cleared from RAM and encrypted at rest. Unlock to access your private library, history, and synced channels.",
                color = Dim,
                fontSize = 14.5.sp,
                lineHeight = 21.sp,
                textAlign = TextAlign.Center,
            )

            if (pendingCount > 0) {
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(Warn.copy(alpha = 0.14f))
                        .border(0.75.dp, Warn.copy(alpha = 0.45f), PillShape)
                        .padding(horizontal = 14.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(Warn),
                    )
                    Text(
                        text = "$pendingCount sealed update${if (pendingCount == 1) "" else "s"} queued",
                        color = Warn,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }

            if (playbackActive) {
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(Accent.copy(alpha = 0.14f))
                        .border(0.75.dp, Accent.copy(alpha = 0.4f), PillShape)
                        .padding(horizontal = 14.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    Icon(
                        imageVector = MusicNoteIcon,
                        contentDescription = null,
                        tint = Accent,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "Background audio / cast continues playing",
                        color = Accent,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
        }

        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            vaultError?.let { err ->
                Text(
                    text = err,
                    color = Danger,
                    fontSize = 13.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            PrimaryBrandButton(
                text = if (busy) "Unlocking…" else "Unlock with Biometrics / PIN",
                icon = LockOpenIcon,
                enabled = !busy,
                onClick = onUnlock,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
