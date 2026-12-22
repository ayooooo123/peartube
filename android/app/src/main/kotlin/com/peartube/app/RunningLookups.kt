package com.peartube.app

/** How long an entry may say that its lookup runs. The engine ends a lookup before this. */
private const val LOOKUP_LIMIT_MS = 20_000L

/**
 * True while the engine reports a running lookup for this entry. A closed file has no lookup: engines without
 * the 'idle' state report 'discovering' for it too, so only an open file counts.
 */
fun Entry.lookupRuns(): Boolean = healthOpen && swarmState.equals("discovering", ignoreCase = true)

/**
 * Ends each lookup that the engine reports for longer than [LOOKUP_LIMIT_MS]. An engine without the 'idle'
 * state never says that a lookup failed, and it sends no update when a lookup ends with no peers.
 */
internal class RunningLookups {
    private val since = HashMap<String, Long>() // entry key -> when the lookup was first seen

    /** Takes a [list] fresh from the engine, seen at [now], and returns it with the overdue lookups ended. */
    fun read(list: List<Entry>, now: Long): List<Entry> {
        val running = list.filter { it.lookupRuns() }.mapTo(HashSet()) { it.key }
        since.keys.retainAll(running)
        running.forEach { since.putIfAbsent(it, now) }
        return ended(list, now)
    }

    /** The [list] with the overdue lookups ended. */
    fun ended(list: List<Entry>, now: Long): List<Entry> {
        if (since.values.none { now - it >= LOOKUP_LIMIT_MS }) return list
        return list.map { entry ->
            val start = since[entry.key]
            if (start != null && now - start >= LOOKUP_LIMIT_MS && entry.lookupRuns()) entry.copy(swarmState = "idle")
            else entry
        }
    }

    /** The time from [now] until the next lookup is overdue, or null when none is left. */
    fun nextEndIn(now: Long): Long? = since.values.map { it + LOOKUP_LIMIT_MS - now }.filter { it > 0 }.minOrNull()
}
