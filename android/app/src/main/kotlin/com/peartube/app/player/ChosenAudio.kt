package com.peartube.app.player

import java.util.concurrent.ConcurrentHashMap

/**
 * Which copy of a title plays. An address or token that changes when it is opened again does not count. A search result
 * goes by its candidate: its size may be a rounded number from an indexer's text, which two copies can share.
 */
data class AudioFile(val titleId: String, val size: Long, val key: String, val candidateId: String = "") {
    val identity: String
        get() = when {
            candidateId.isNotBlank() -> "$titleId $candidateId"
            titleId.isNotBlank() && size > 0L -> "$titleId $size"
            else -> key
        }
}

/** The audio track a person chose for a file: a recovery or a later play opens a new player. Kept until the app ends. */
object ChosenAudio {
    private val streams = ConcurrentHashMap<String, Int>()

    fun choose(file: AudioFile, stream: Int) {
        streams[file.identity] = stream
    }

    fun of(file: AudioFile): Int? = streams[file.identity]
}
