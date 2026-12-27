package com.peartube.app

/**
 * The external config on screen, and the order of the reads that can replace it. One reply replaces the owner, the
 * relay address and the account copy state together; a reply that is out of date changes nothing. Main thread only.
 */
class ExternalConfigReads {
    /** One config request. [owner] is the account and the engine that it asked. */
    class Read internal constructor(val number: Int, val changes: Int, val owner: Any)

    private class Failure(val owner: Any, val address: String, val text: String)

    var config: ExternalStreamingConfig? = null
        private set
    private var shown: Read? = null
    private var newest = 0
    private var failure: Failure? = null
    private var started = 0
    private var changes = 0
    private val running = mutableSetOf<Read>()

    fun begin(owner: Any): Read = Read(++started, changes, owner).also { running += it }

    fun end(read: Read) {
        running -= read
    }

    /** A tap or a save started or ended: a read from before this moment is out of date. */
    fun changed() {
        changes++
    }

    /** Shows [reply] when [read] is the newest one that ended and nothing changed since it began. */
    fun apply(read: Read, owner: Any?, reply: ExternalStreamingConfig): Boolean {
        if (!isCurrent(read, owner) || read.number <= newest) return false
        newest = read.number
        shown = read
        config = reply
        return true
    }

    /** True when the config on screen came from [owner]. Only then may a tap or a save use it. */
    fun belongsTo(owner: Any?): Boolean = shown != null && shown?.owner == owner

    /** Takes the config and the error off the screen: another account or engine is open. */
    fun withdraw() {
        shown = null
        config = null
        failure = null
    }

    /** True when the screen is out of date and no read that can repair it is on the way. */
    fun needsRead(owner: Any?): Boolean = shown?.let { isCurrent(it, owner) } != true && running.none { isCurrent(it, owner) }

    private fun isCurrent(read: Read, owner: Any?) = read.changes == changes && read.owner == owner

    /** Keeps the error of a tap with the owner and the relay address that it is about. */
    fun fail(owner: Any, address: String, text: String) {
        failure = Failure(owner, address, text)
    }

    fun clearError() {
        failure = null
    }

    /** The error of the last tap, while the config on screen is of the same owner and relay address. */
    val error: String?
        get() = failure?.takeIf { it.owner == shown?.owner && it.address == config?.homeRelay?.url }?.text
}
