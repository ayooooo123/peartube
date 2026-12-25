package com.peartube.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.HeldHere
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryKind
import com.peartube.app.PhoneStorage
import com.peartube.app.PinnedItem
import com.peartube.app.StoredKind
import com.peartube.app.StoredRow
import com.peartube.app.StoredWhy
import com.peartube.app.heldHere
import com.peartube.app.plural

private const val STORAGE_FIRST_ROWS = 30
private const val STORAGE_MORE_ROWS = 100

private val STORAGE_WATCH_KINDS = setOf(StoredKind.Film, StoredKind.Show, StoredKind.Video)

/** "Saved here", "Cached" or "Streaming from a holder": what this phone holds of a title, in plain words. */
private fun heldLabel(row: StoredRow): String = if (row.why == StoredWhy.Temporary) "Cached" else "Saved here"

/** One title the library lists that this phone holds none of: it streams from whoever has it. */
private data class HolderRow(val title: String, val kind: StoredKind, val size: Long, val entries: List<Entry>)

/**
 * Library titles this phone holds nothing of, so Storage says so instead of presenting them as held.
 * A title counts as held when any of its files is saved, cached or pinned here.
 * [vaultLocked] applies the same gate the library uses: a subscriber-locked entry, or a private one while the
 * vault is locked, is never named, sized or offered here.
 */
private fun holderRows(catalog: LibraryCatalog, pins: List<PinnedItem>, vaultLocked: Boolean): List<HolderRow> {
    val pinnedKeys = pins.mapTo(HashSet()) { it.key }
    val out = ArrayList<HolderRow>()
    for (tile in catalog.tiles) {
        val items = tile.items.map { it.entry }
        if (items.isEmpty()) continue
        if (items.any { it.locked || (it.isPrivate && vaultLocked) }) continue
        if (items.any { heldHere(it) != HeldHere.Holder || it.pinned || it.key in pinnedKeys }) continue
        // Save exactly what the row sizes: every file the title lists, so the number shown is the number saved.
        val save = items
        out += HolderRow(
            title = tile.title.ifBlank { items.first().title },
            kind = when (tile.kind) {
                LibraryKind.Movie -> StoredKind.Film
                LibraryKind.Series -> StoredKind.Show
                LibraryKind.Clip -> StoredKind.Video
                LibraryKind.Album -> StoredKind.Music
            },
            size = save.sumOf { it.size.coerceAtLeast(0L) },
            entries = save,
        )
    }
    return out.sortedByDescending { it.size }
}

/** One line of the Storage list: the title, its facts, what the phone holds, and what can be done about it. */
private data class StorageLine(
    val title: String,
    val facts: String,
    val bytes: Long,
    val remove: StoredRow? = null,
    val save: List<Entry>? = null,
)

private fun storageLines(stored: PhoneStorage, holders: List<HolderRow>): List<StorageLine> = buildList {
    for (row in stored.saved) {
        add(StorageLine(row.title, "${heldLabel(row)} · ${storedFacts(row)}", row.bytes, remove = row))
    }
    for (row in stored.temporary) {
        add(StorageLine(row.title, "${heldLabel(row)} · ${storedFacts(row)}", row.bytes))
    }
    for (holder in holders) {
        add(
            StorageLine(
                title = holder.title,
                facts = "Streaming from a holder · ${holder.kind.label} · ${mediaSize(holder.size)}",
                bytes = holder.size,
                save = holder.entries,
            ),
        )
    }
}

/** Bytes PearTube uses on this phone: what it holds under a title, what it fetched to play, and the rest. */
private fun usedBytes(stored: PhoneStorage, cachedBytes: Long, unnamedBytes: Long): Long {
    val held = stored.savedBytes.coerceAtLeast(0L)
    val cached = cachedBytes.coerceAtLeast(0L)
    val rest = unnamedBytes.coerceAtLeast(0L)
    return (held + cached.coerceAtMost(Long.MAX_VALUE - held)).let { it + rest.coerceAtMost(Long.MAX_VALUE - it) }
}

/** The one storage number on Settings: bytes used here, and how many items make them up. Tapping opens the sheet. */
@Composable
internal fun StorageSummaryRow(model: AppModel, stored: PhoneStorage, onOpen: () -> Unit) {
    val status by model.status.collectAsState()
    val unnamed = stored.unnamedBytes(status?.blobBytes ?: 0L, status?.pinnedBytes ?: 0L)
    val total = usedBytes(stored, status?.cachedBytes ?: 0L, unnamed)
    val items = stored.saved.size + stored.temporary.size
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .semantics { contentDescription = "Storage" }
            .tactilePress(onClick = onOpen)
            .padding(14.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = "${mediaSize(total)} · ${plural(items, "item", "items")}",
                color = Ink,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
                style = TabularNumStyle,
            )
            Text("See what's on this device", color = BrandHover, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
        }
        Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
    }
}

/** The one Storage sheet: what uses the space, how to free it, one list of what is here, and the sharing switch. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun StorageSheet(model: AppModel, onClose: () -> Unit) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onClose,
        sheetState = sheetState,
        containerColor = CardBg,
        contentColor = Ink,
    ) {
        StorageSheetBody(model)
    }
}

/** The sheet's content, inside the Material3 sheet window. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun StorageSheetBody(model: AppModel) {
    val status by model.status.collectAsState()
    val settings by model.settings.collectAsState()
    val identity by model.identity.collectAsState()
    val catalog by model.catalog.collectAsState()
    val pins by model.pinnedItems.collectAsState()
    val vault by model.vaultStatus.collectAsState()
    val stored = rememberPhoneStorage(model)
    val vaultLocked = vault.configured && vault.locked
    val holders = remember(catalog, pins, vaultLocked) { holderRows(catalog, pins, vaultLocked) }
    val lines = remember(stored, holders) { storageLines(stored, holders) }
    var removing by remember { mutableStateOf<StoredRow?>(null) }

    val cachedBytes = (status?.cachedBytes ?: 0L).coerceAtLeast(0L)
    val unnamed = stored.unnamedBytes(status?.blobBytes ?: 0L, status?.pinnedBytes ?: 0L)
    val total = usedBytes(stored, cachedBytes, unnamed)
    val items = stored.saved.size + stored.temporary.size

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState())
            .testTag("storage.sheet")
            .padding(horizontal = 20.dp)
            .padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("Storage", color = Ink, fontSize = 22.sp, fontWeight = FontWeight.Bold)
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = mediaSize(total),
                    color = Ink,
                    fontSize = 34.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-1).sp,
                    style = TabularNumStyle,
                )
                Text("used on this device", color = Dim, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
            }
            Text("${plural(items, "item", "items")} in your library", color = Dim, fontSize = 13.sp)
        }

        StorageKindBar(stored)

        Text("On this device", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        Text(
            text = "${plural(stored.saved.size, "title", "titles")} · ${mediaSize(stored.savedBytes)} · biggest first",
            color = Dim,
            fontSize = 13.sp,
            style = TabularNumStyle,
        )
        StorageLines(model, lines) { removing = it }
        if (stored.lockedItems > 0) {
            StorageNote("Locked items", "${plural(stored.lockedItems, "item", "items")} · Unlock your vault to see them", stored.lockedBytes)
        }
        if (unnamed > 0L) {
            StorageNote("Files PearTube can't name", "Not linked to any title. Kept to be safe.", unnamed)
        }

        Text("Kept for others", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        Column(Modifier.fillMaxWidth().cardSurface(CardShape).padding(horizontal = 14.dp)) {
            HardwareToggleLine(
                title = "Make my library available",
                checked = settings.makeLibraryAvailable,
                subtitle = "Files you have already watched stay on this device so others can stream them.",
                onToggle = { model.setMakeLibraryAvailable(it) },
            )
        }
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

/** Music / Video / Other at a glance: one bar and its legend. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun StorageKindBar(stored: PhoneStorage) {
    val groups = listOf(
        Triple("Music", stored.savedBytesOf(setOf(StoredKind.Music)) + temporaryBytesOf(stored, setOf(StoredKind.Music)), BrandHover),
        Triple("Video", stored.savedBytesOf(STORAGE_WATCH_KINDS) + temporaryBytesOf(stored, STORAGE_WATCH_KINDS), Accent),
        Triple("Other", stored.savedBytesOf(setOf(StoredKind.Other)) + temporaryBytesOf(stored, setOf(StoredKind.Other)), Dim),
    ).filter { it.second > 0L }
    if (groups.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().height(10.dp),
            horizontalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            for ((_, bytes, color) in groups) {
                Box(
                    Modifier
                        .weight(bytes.coerceAtLeast(1L).toFloat())
                        .fillMaxWidth()
                        .height(10.dp)
                        .clip(PillShape)
                        .background(color),
                )
            }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            for ((label, bytes, color) in groups) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(Modifier.size(8.dp).clip(CircleShape).background(color))
                    Text("$label ${mediaSize(bytes)}", color = Dim, fontSize = 12.sp)
                }
            }
        }
    }
}

private fun temporaryBytesOf(stored: PhoneStorage, kinds: Set<StoredKind>): Long =
    stored.temporary.sumOf { if (it.kind in kinds) it.bytes else 0L }

/** The one list of what is here: saved and cached rows with their Remove, and titles that stream from a holder. */
@Composable
private fun StorageLines(model: AppModel, lines: List<StorageLine>, onRemove: (StoredRow) -> Unit) {
    if (lines.isEmpty()) return
    var limit by rememberSaveable { mutableStateOf(STORAGE_FIRST_ROWS) }
    Column(
        modifier = Modifier.fillMaxWidth().cardSurface(CardShape).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        for (line in lines.take(limit)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(line.title, color = Ink, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(line.facts, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(mediaSize(line.bytes), color = Ink, fontSize = 13.sp, fontWeight = FontWeight.Medium, style = TabularNumStyle)
                    val remove = line.remove
                    val save = line.save
                    if (remove != null && remove.canRemove) {
                        val action = if (remove.why == StoredWhy.Owned) "Delete from library" else "Remove"
                        Box(
                            modifier = Modifier
                                .cardSurface(PillShape)
                                .semantics { contentDescription = "$action: ${remove.title}" }
                                .tactilePress { onRemove(remove) }
                                .padding(horizontal = 13.dp, vertical = 7.dp),
                        ) {
                            Text(action, color = Ink, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                        }
                    } else if (save != null) {
                        Box(
                            modifier = Modifier
                                .cardSurface(PillShape)
                                .semantics { contentDescription = "Save to this phone: ${line.title}" }
                                .tactilePress { if (save.size == 1) model.pinEntry(save.first()) else model.pinEntries(save, on = true) }
                                .padding(horizontal = 13.dp, vertical = 7.dp),
                        ) {
                            Text("Save to this phone", color = BrandHover, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                }
            }
        }
        if (lines.size > limit) {
            Text(
                text = "+${lines.size - limit} more",
                color = BrandHover,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.fillMaxWidth().tactilePress { limit += STORAGE_MORE_ROWS }.padding(vertical = 8.dp),
            )
        }
    }
}

/** A quiet row for bytes that have no title, kept in the same list so nothing is hidden. */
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

