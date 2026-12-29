package com.peartube.app

/** True when a lookup of [e] ended well and found no device that has it, and this phone has no whole copy. */
fun noDeviceHasIt(e: Entry): Boolean = e.swarmState.equals("settled", ignoreCase = true) && e.playable == false

/**
 * Remembers the songs that a lookup found on no device. The engine keeps only its last few lookups and then reports
 * such a song as never looked up, so its list alone would forget. Kept in memory only: a restart checks anew.
 */
internal class NoDeviceSongs {
    private val marked = HashSet<String>()

    /** Songs whose last verdict no longer counts, though the engine may still report it. */
    private val outdated = HashSet<String>()

    /** Learns from a [list] fresh from the engine, and returns it as [shown]. A verdict counts only while [online]. */
    fun read(list: List<Entry>, online: Boolean): List<Entry> {
        for (e in list) {
            if (!isMusicEntry(e)) continue
            if (noDeviceHasIt(e)) {
                if (!online) outdated += e.key else if (e.key !in outdated) marked += e.key
            } else {
                outdated -= e.key
                if (e.playable == true || e.local || e.seeders > 0) marked -= e.key
            }
        }
        return shown(list)
    }

    /** The [list] with each marked song still found on no device, except while a new lookup of it runs. */
    fun shown(list: List<Entry>): List<Entry> {
        if (marked.isEmpty() && outdated.isEmpty()) return list
        return list.map { e ->
            when {
                e.key in outdated && noDeviceHasIt(e) -> e.copy(swarmState = "idle")
                e.key in marked && !e.lookupRuns() && !noDeviceHasIt(e) -> e.copy(swarmState = "settled", playable = false)
                else -> e
            }
        }
    }

    /** The network changed: what an earlier one could not reach says nothing about this one. True when a mark ends. */
    fun networkChanged(): Boolean {
        if (marked.isEmpty()) return false
        outdated += marked
        marked.clear()
        return true
    }

    /** A device sent bytes of [key]. Returns true when that ends its mark. */
    fun answered(key: String): Boolean = marked.remove(key) && outdated.add(key)

    /** The player tried [key] on this network and got nothing, so the engine's verdict is new again. */
    fun tried(key: String) {
        outdated -= key
    }
}
