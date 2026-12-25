package com.peartube.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.PhoneStorage
import com.peartube.app.Screen
import com.peartube.app.StoredKind
import com.peartube.app.StoredRow
import com.peartube.app.StoredWhy
import com.peartube.app.phoneStorage
import com.peartube.app.plural

private val WATCH_KINDS = setOf(StoredKind.Film, StoredKind.Show, StoredKind.Video)

@Composable
internal fun rememberPhoneStorage(model: AppModel): PhoneStorage {
    val status by model.status.collectAsState()
    val entries by model.entries.collectAsState()
    val catalog by model.catalog.collectAsState()
    val pins by model.pinnedItems.collectAsState()
    val vault by model.vaultStatus.collectAsState()
    val channel = status?.takeIf { it.writable }?.channel.orEmpty()
    val writer = status?.writer.orEmpty()
    val vaultLocked = vault.configured && vault.locked
    // Status changes every second; the rows depend only on the library and the pins.
    return remember(entries, catalog, pins, channel, writer, vaultLocked) {
        phoneStorage(entries, catalog, pins, channel, writer, vaultLocked)
    }
}

/** Under a library list of what is here: how it fits into Storage's total, with a way there. */
@Composable
internal fun StorageShare(model: AppModel, music: Boolean, modifier: Modifier = Modifier) {
    val stored = rememberPhoneStorage(model)
    val bytes = stored.savedBytesOf(if (music) setOf(StoredKind.Music) else WATCH_KINDS)
    if (bytes <= 0L) return
    val name = if (music) "Music is" else "Films, shows and videos are"
    Text(
        text = "$name ${mediaSize(bytes)} of the ${mediaSize(stored.savedBytes)} saved by you. See storage",
        color = BrandHover,
        fontSize = 13.sp,
        modifier = modifier.tactilePress {
            model.settingsWorkspaceName.value = "Media"
            model.pushScreen(Screen.Settings)
        },
    )
}

/** A row's facts, without the honest state: kind, artist, count, and download progress. */
internal fun storedFacts(row: StoredRow): String = listOfNotNull(
    row.kind.label,
    row.artist.takeIf { row.kind == StoredKind.Music && it.isNotBlank() },
    when (row.kind) {
        StoredKind.Music -> plural(row.keys.size, "song", "songs")
        StoredKind.Show -> plural(row.keys.size, "file", "files")
        else -> null
    },
    "Getting, ${mediaSize(row.bytes)} of ${mediaSize(row.size)}".takeIf { row.getting },
).joinToString(" · ")

@Composable
internal fun RemoveDialog(row: StoredRow, frees: Boolean, cacheMaxGb: Int, onKeep: () -> Unit, onRemove: () -> Unit) {
    val owned = row.why == StoredWhy.Owned
    val action = when {
        !row.seenElsewhere -> "Remove anyway"
        owned -> "Delete from library"
        else -> "Remove"
    }
    AlertDialog(
        onDismissRequest = onKeep,
        containerColor = CardElevated,
        title = {
            Text(if (row.seenElsewhere) "Remove ${row.title}?" else "No other copy seen right now", color = Ink)
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (!row.seenElsewhere) {
                    Text(
                        "${row.title} is only on this phone, as far as PearTube can see. " +
                            "If you remove it and no device has a copy, it is gone for good.",
                        color = Warn,
                        fontSize = 14.sp,
                    )
                }
                val files = if (row.keys.size > 1) " All ${row.keys.size} files go." else ""
                Text(
                    text = if (owned) {
                        "This removes it from every device. It deletes the only copy on this device.$files"
                    } else {
                        "It moves to Temporary" + (if (cacheMaxGb > 0) ", which clears itself above $cacheMaxGb GB." else ".") + files
                    },
                    color = Dim,
                    fontSize = 14.sp,
                )
            }
        },
        confirmButton = {
            TextButton(onClick = onRemove) {
                Text(if (frees) "$action · frees ${mediaSize(row.bytes)}" else action, color = Danger)
            }
        },
        dismissButton = {
            TextButton(onClick = onKeep) { Text("Keep on this phone", color = Ink, fontWeight = FontWeight.SemiBold) }
        },
    )
}
