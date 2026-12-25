package com.peartube.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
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

private const val FIRST_ROWS = 30
private const val MORE_ROWS = 100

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

/** Storage's "Saved by you" titles with their Remove, and the saved bytes that no title explains. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SavedByYou(model: AppModel, stored: PhoneStorage) {
    val status by model.status.collectAsState()
    val identity by model.identity.collectAsState()
    val settings by model.settings.collectAsState()
    var picked by rememberSaveable { mutableStateOf<StoredKind?>(null) }
    var removing by remember { mutableStateOf<StoredRow?>(null) }

    Text("Saved by you", color = Ink, fontSize = 17.sp, fontWeight = FontWeight.Bold)
    Text("You chose to keep these here. They stay until you remove them.", color = Dim, fontSize = 12.5.sp, lineHeight = 17.5.sp)
    Text(
        text = "${plural(stored.saved.size, "title", "titles")} · ${mediaSize(stored.savedBytes)} · biggest first",
        color = Ink,
        fontSize = 13.sp,
        fontWeight = FontWeight.Medium,
        style = TabularNumStyle,
    )
    val kinds = StoredKind.entries.filter { kind -> stored.saved.any { it.kind == kind } }
    val kind = picked?.takeIf { it in kinds }
    if (kinds.size > 1) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            WatchChip("All ${mediaSize(stored.savedBytes)}", selected = kind == null, onClick = { picked = null })
            for (option in kinds) {
                WatchChip(
                    "${option.filter} ${mediaSize(stored.savedBytesOf(setOf(option)))}",
                    selected = kind == option,
                    onClick = { picked = option },
                )
            }
        }
    }
    StorageRows(stored.saved.filter { kind == null || it.kind == kind }) { removing = it }
    if (stored.lockedItems > 0) {
        StorageNote("Locked items", "${plural(stored.lockedItems, "item", "items")} · Unlock your vault to see them", stored.lockedBytes)
    }
    val unnamed = stored.unnamedBytes(status?.blobBytes ?: 0L, status?.pinnedBytes ?: 0L)
    if (unnamed > 0L) {
        // Without a title nobody can tell what would be lost, and the engine lists these bytes only as one total.
        StorageNote("Files PearTube can't name", "Not linked to any title. Kept to be safe.", unnamed)
    }

    removing?.let { row ->
        // The engine keeps a deleted file's bytes while another device can still write to the channel.
        val frees = row.why == StoredWhy.Owned && identity?.writers?.all { it.selfDevice } == true
        RemoveDialog(row, frees, settings.cacheMaxGb, onKeep = { removing = null }) {
            removing = null
            model.removeFromPhone(row)
        }
    }
}

/** What playing left here. No row has a Remove: the engine clears these by itself. */
@Composable
internal fun TemporaryTitles(stored: PhoneStorage) = StorageRows(stored.temporary, onRemove = null)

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

@Composable
private fun StorageRows(rows: List<StoredRow>, onRemove: ((StoredRow) -> Unit)?) {
    if (rows.isEmpty()) return
    var limit by rememberSaveable { mutableStateOf(FIRST_ROWS) }
    Column(
        modifier = Modifier.fillMaxWidth().cardSurface(CardShape).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        for (row in rows.take(limit)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(row.title, color = Ink, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(storedFacts(row), color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(mediaSize(row.bytes), color = Ink, fontSize = 13.sp, fontWeight = FontWeight.Medium, style = TabularNumStyle)
                    if (onRemove != null && row.canRemove) {
                        val action = if (row.why == StoredWhy.Owned) "Delete from library" else "Remove"
                        Box(
                            modifier = Modifier
                                .cardSurface(PillShape)
                                .semantics { contentDescription = "$action: ${row.title}" }
                                .tactilePress { onRemove(row) }
                                .padding(horizontal = 13.dp, vertical = 7.dp),
                        ) {
                            Text(action, color = Ink, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                }
            }
        }
        if (rows.size > limit) {
            Text(
                text = "+${rows.size - limit} more",
                color = BrandHover,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.fillMaxWidth().tactilePress { limit += MORE_ROWS }.padding(vertical = 8.dp),
            )
        }
    }
}

private fun storedFacts(row: StoredRow): String = listOfNotNull(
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
private fun StorageNote(title: String, text: String, bytes: Long) {
    Row(
        modifier = Modifier.fillMaxWidth().cardSurface(CardShape).padding(12.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = Ink, fontSize = 14.sp)
            Text(text, color = Dim, fontSize = 12.sp)
        }
        Text(mediaSize(bytes), color = Ink, fontSize = 13.sp, fontWeight = FontWeight.Medium, style = TabularNumStyle)
    }
}

@Composable
private fun RemoveDialog(row: StoredRow, frees: Boolean, cacheMaxGb: Int, onKeep: () -> Unit, onRemove: () -> Unit) {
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
