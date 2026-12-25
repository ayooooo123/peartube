package com.peartube.app

import java.util.Locale

/** Why a title is on this phone. Only [Owned] and [Pinned] are "Saved by you", and each has its own way off. */
enum class StoredWhy {
    /** Listed by this device's own channel: only the library delete removes it. */
    Owned,

    /** Another channel's file that the user asked to keep. */
    Pinned,

    /** Fetched to play; the engine clears the oldest by itself. */
    Temporary,
}

enum class StoredKind(val label: String, val filter: String) {
    Film("Film", "Films"),
    Show("Show", "Shows"),
    Video("Creator video", "Creator videos"),
    Music("Music", "Music"),
    Other("Other", "Other"),
}

/** One title in Storage. The songs of an album, or the episodes of a show, that are here for one reason are one row. */
data class StoredRow(
    val id: String,
    val title: String,
    val artist: String,
    val kind: StoredKind,
    val why: StoredWhy,
    /** Bytes held here now, and the whole size; they differ while a title is part downloaded. */
    val bytes: Long,
    val size: Long,
    val keys: List<String>,
    val canRemove: Boolean,
    /** True only when a connected device holds every file of the row. Not knowing counts as false. */
    val seenElsewhere: Boolean,
) {
    val getting: Boolean get() = why == StoredWhy.Pinned && bytes < size
}

data class PhoneStorage(
    /** Downloads still running first, then largest first. */
    val saved: List<StoredRow>,
    val temporary: List<StoredRow>,
    /** Saved items whose titles must not show while the vault is locked. */
    val lockedItems: Int,
    val lockedBytes: Long,
    private val ownedBytes: Long,
    private val pinnedBytes: Long,
    private val downloading: Boolean,
) {
    val savedBytes: Long get() = ownedBytes + pinnedBytes

    fun savedBytesOf(kinds: Set<StoredKind>): Long = saved.sumOf { if (it.kind in kinds) it.bytes else 0L }

    /**
     * Saved bytes in the engine's totals ([owned], and [held] for pinned and kept files) that no title explains.
     * While a pin downloads, its size here and [held] come from different moments, so only [owned] is compared.
     */
    fun unnamedBytes(owned: Long, held: Long): Long {
        val engineOwned = owned.coerceAtLeast(0L)
        val engineAll = engineOwned + held.coerceIn(0L, Long.MAX_VALUE - engineOwned)
        val gap = engineAll - savedBytes
        return (if (downloading) minOf(gap, engineOwned - ownedBytes) else gap).coerceAtLeast(0L)
    }
}

/**
 * What this phone actually holds of a title, in plain words. Storage says this per title so a library the Mac
 * saved is never presented as if the phone held it.
 */
enum class HeldHere(val label: String) {
    /** Whole and kept here. */
    Saved("Saved here"),

    /** Part of it, or a copy the engine may clear by itself. */
    Cached("Cached"),

    /** None of it here: it plays from whoever holds it. */
    Holder("Streaming from a holder"),
}

/** [e]'s honest state on this phone: what it holds, not what the library claims. */
fun heldHere(e: Entry): HeldHere = when {
    e.local -> HeldHere.Saved
    e.cachedBytes > 0L -> HeldHere.Cached
    else -> HeldHere.Holder
}

/**
 * Bytes of [e] held here. The engine sends `listedBytes` when one file is listed under several ids, so that the
 * rows add up to the disk total instead of counting the file twice.
 */
private fun storedBytes(e: Entry): Long =
    e.listedBytes ?: ((if (e.local) e.size else e.cachedBytes.coerceIn(0L, e.size.coerceAtLeast(0L))) + e.copyBytes)

/** With [vaultLocked], a private title is counted but never named. */
fun phoneStorage(
    entries: List<Entry>,
    catalog: LibraryCatalog,
    pins: List<PinnedItem>,
    /** The channel this device can write to, or empty. */
    channel: String,
    writer: String,
    vaultLocked: Boolean,
): PhoneStorage {
    fun hidden(e: Entry) = e.locked || (e.isPrivate && vaultLocked)
    val tiles = HashMap<String, LibraryTile>()
    for (tile in catalog.tiles) {
        for (item in tile.items) {
            tiles[item.entry.key] = tile
            for (alt in item.alts) tiles[alt.key] = tile
        }
    }
    val pinsLeft = pins.associateByTo(LinkedHashMap()) { it.key }
    val rows = LinkedHashMap<String, StoredRow>()
    val totals = LongArray(StoredWhy.entries.size)
    var lockedItems = 0
    var lockedBytes = 0L

    for (e in entries) {
        val pin = pinsLeft.remove(e.key)
        val inOwnChannel = channel.isNotEmpty() && e.source == channel
        // `local` is also true for a finished pin, and an owned file can be pinned too. The key names the device
        // that added the file (id/writer/blobs:offset), so it tells the two apart.
        val addedHere = inOwnChannel && writer.isNotEmpty() && "/$writer/" in e.key
        val why = when {
            e.local && addedHere -> StoredWhy.Owned
            pin != null || e.pinned -> StoredWhy.Pinned
            e.local -> StoredWhy.Owned
            e.cachedBytes > 0L -> StoredWhy.Temporary
            else -> continue
        }
        val bytes = if (pin != null && !e.local) pin.localBytes else storedBytes(e)
        totals[why.ordinal] += bytes
        if (hidden(e)) {
            if (why != StoredWhy.Temporary) {
                lockedItems++
                lockedBytes += bytes
            }
            continue
        }
        val tile = tiles[e.key]
        val id = "${why.name}/${tile?.key ?: e.key}"
        val before = rows[id]
        rows[id] = StoredRow(
            id = id,
            // A tile can take its name from a private version of the title.
            title = tile?.takeIf { t -> t.items.none { hidden(it.entry) } }?.title.orEmpty()
                .ifBlank { e.title.ifBlank { e.id.ifBlank { e.key } } },
            artist = tile?.artist.orEmpty(),
            kind = when (tile?.kind) {
                LibraryKind.Movie -> StoredKind.Film
                LibraryKind.Series -> StoredKind.Show
                LibraryKind.Clip -> StoredKind.Video
                LibraryKind.Album -> StoredKind.Music
                null -> StoredKind.Other
            },
            why = why,
            bytes = bytes + (before?.bytes ?: 0L),
            size = e.size + (before?.size ?: 0L),
            keys = before?.keys.orEmpty() + e.key,
            canRemove = before?.canRemove != false && (why == StoredWhy.Pinned || (why == StoredWhy.Owned && inOwnChannel)),
            seenElsewhere = before?.seenElsewhere != false && e.healthOpen && e.seeders > 0,
        )
    }

    // A pin whose title left the library still holds bytes, and nothing says whether it was private.
    for (pin in pinsLeft.values) {
        totals[StoredWhy.Pinned.ordinal] += pin.localBytes
        if (vaultLocked) {
            lockedItems++
            lockedBytes += pin.localBytes
            continue
        }
        val id = "${StoredWhy.Pinned.name}/${pin.key}"
        rows[id] = StoredRow(
            id = id,
            title = pin.title.ifBlank { pin.id.ifBlank { pin.key } },
            artist = "",
            kind = StoredKind.Other,
            why = StoredWhy.Pinned,
            bytes = pin.localBytes,
            size = pin.size,
            keys = listOf(pin.key),
            canRemove = true,
            seenElsewhere = false,
        )
    }

    val (temporary, saved) = rows.values
        .sortedWith(
            compareByDescending<StoredRow> { it.getting }
                .thenByDescending { it.bytes }
                .thenBy { it.title.lowercase(Locale.ROOT) },
        )
        .partition { it.why == StoredWhy.Temporary }
    return PhoneStorage(
        saved = saved,
        temporary = temporary,
        lockedItems = lockedItems,
        lockedBytes = lockedBytes,
        ownedBytes = totals[StoredWhy.Owned.ordinal],
        pinnedBytes = totals[StoredWhy.Pinned.ordinal],
        downloading = downloadingPins(pins).isNotEmpty(),
    )
}
