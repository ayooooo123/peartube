package com.peartube.app.player

import java.util.concurrent.ConcurrentHashMap

/**
 * Which copy of a title plays. A library entry goes by its [key]. The key of a stream from outside is new at each play,
 * so that goes by its candidate, or without one by the title and size of its session.
 */
data class AudioFile(val key: String, val externalId: String?, val candidateId: String?, val externalSize: Long?) {
    val identity: String
        get() = when {
            !candidateId.isNullOrBlank() -> "$externalId $candidateId"
            !externalId.isNullOrBlank() && externalSize != null && externalSize > 0L -> "$externalId $externalSize"
            else -> key
        }
}

/** The audio track a person chose for a file: a recovery or a later play opens a new player. Kept until the app ends. */
object ChosenAudio {
    private val streams = ConcurrentHashMap<String, Int>()

    fun ask(handle: Long, file: AudioFile, stream: Int) {
        streams[file.identity] = stream
    }

    fun playing(handle: Long, file: AudioFile, audio: Int?) {}

    fun of(file: AudioFile): Int? = streams[file.identity]
}
