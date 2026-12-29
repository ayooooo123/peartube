package com.peartube.app

/** True when a lookup of [e] ended well and found no device that has it, and this phone has no whole copy. */
fun noDeviceHasIt(e: Entry): Boolean = e.swarmState.equals("settled", ignoreCase = true) && e.playable == false

/**
 * Remembers the songs that a finished lookup found on no device. The engine keeps only its last few lookups and then
 * reports such a song as never looked up, so its list alone would forget. Kept in memory only: a restart checks anew.
 * A lookup counts only when it began after the last [clear] and after a device last sent bytes of the song.
 */
internal class NoDeviceSongs {
    private val marked = HashSet<String>()

    /** Song key -> its bytes on this phone in the last list. More bytes in the next one came from a device. */
    private val heldBytes = HashMap<String, Long>()

    /** Song key -> when a list first showed new bytes of it. */
    private val sentAt = HashMap<String, Long>()
    private var clearedAt = System.currentTimeMillis()

    /** Learns from a [list] fresh from the engine, and returns it as [shown]. An offline phone learns no new marks. */
    fun read(list: List<Entry>, online: Boolean): List<Entry> {
        for (e in list) {
            if (!isMusicEntry(e)) continue
            val before = heldBytes.put(e.key, e.cachedBytes)
            if (before != null && e.cachedBytes > before) {
                marked -= e.key
                sentAt[e.key] = System.currentTimeMillis()
            }
            if (e.playable == true || e.local || e.seeders > 0) {
                marked -= e.key
            } else if (online && noDeviceHasIt(e) && e.lookedUpAt > maxOf(clearedAt, sentAt[e.key] ?: 0L)) {
                marked += e.key
            }
        }
        return shown(list)
    }

    /** The [list] with each marked song on no device, except while a lookup of it runs, and with no other song so. */
    fun shown(list: List<Entry>): List<Entry> = list.map { e ->
        when {
            e.key in marked -> if (e.lookupRuns() || noDeviceHasIt(e)) e else e.copy(swarmState = "settled", playable = false)
            noDeviceHasIt(e) && isMusicEntry(e) -> e.copy(swarmState = "idle")
            else -> e
        }
    }

    /** Ends every mark: what a lookup found before now no longer counts. True when there was a mark. */
    fun clear(): Boolean {
        clearedAt = System.currentTimeMillis()
        return marked.isNotEmpty().also { marked.clear() }
    }
}
