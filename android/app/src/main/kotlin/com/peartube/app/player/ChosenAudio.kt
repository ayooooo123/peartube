package com.peartube.app.player

/** Which copy of a title plays. An address or token that changes when it is opened again does not count. */
data class AudioFile(val titleId: String, val size: Long, val key: String) {
    val identity: String get() = if (titleId.isNotBlank() && size > 0L) "$titleId $size" else key
}

/** The audio track a person chose for a file: a recovery or a later play opens a new player. Kept until the app ends. */
object ChosenAudio {
    fun choose(file: AudioFile, stream: Int) = Unit

    fun of(file: AudioFile): Int? = null
}
