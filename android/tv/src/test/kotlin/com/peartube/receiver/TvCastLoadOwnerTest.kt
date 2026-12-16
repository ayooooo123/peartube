package com.peartube.receiver

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Test

class TvCastLoadOwnerTest {
    // Reached by name, so this file also compiles where the TV does not yet track which player holds a cast load.
    private class Owner {
        val ended = mutableListOf<Long>()
        private val value: Any

        init {
            val cls = runCatching { Class.forName("com.peartube.receiver.TvCastLoadOwner") }.getOrNull()
            assertNotNull("the TV tracks which of its players holds a cast load", cls)
            val onEnded: (Long) -> Unit = { ended += it }
            value = cls!!.getConstructor(Function1::class.java).newInstance(onEnded)
        }

        private fun call(name: String, type: Class<*>, arg: Any?): Any? =
            value.javaClass.getMethod(name, type).invoke(value, arg)

        fun video(seq: Long?) = call("video", java.lang.Long::class.java, seq)
        fun music(seq: Long?) = call("music", java.lang.Long::class.java, seq)
        fun releaseMusic(seq: Long) = call("releaseMusic", Long::class.javaPrimitiveType!!, seq) as Boolean
        fun finish(seq: Long) = call("finish", Long::class.javaPrimitiveType!!, seq) as Boolean
        val musicSeq: Long? get() = value.javaClass.getMethod("getMusicSeq").invoke(value) as Long?
    }

    @Test
    fun anAudioOnlyCastMovedToTheMusicPlayerKeepsItsLoad() {
        val owner = Owner()
        owner.video(5)
        // ReceiverActivity: the music player takes the load, then the video player closes, then the music player
        // opens it.
        owner.music(5)
        owner.video(null)
        owner.music(5)
        assertEquals("the receiver keeps reading for the moved cast", emptyList<Long>(), owner.ended)
        owner.music(null)
        assertEquals(listOf(5L), owner.ended)
    }

    @Test
    fun aCastThatPlayedToItsEndStaysEndedWhenItsPlayerCloses() {
        val owner = Owner()
        // The music player reported the track ended, then stopped.
        owner.music(5)
        owner.finish(5)
        owner.music(null)
        // The video player reported the film ended, then closed.
        owner.video(6)
        owner.finish(6)
        owner.video(null)
        assertEquals("the sender still shows both as finished", emptyList<Long>(), owner.ended)
        // A later cast that stops early ends as before.
        owner.video(7)
        owner.video(null)
        assertEquals(listOf(7L), owner.ended)
    }

    @Test
    fun aTrackThatEndsAfterANewerTrackTookItsPlaceLeavesTheNewerOneAlone() {
        val owner = Owner()
        owner.music(5)
        // Track 5 reported its end; while that report was under way, track 7 took the music player.
        owner.music(7)
        assertFalse("the old track's end marks nothing", owner.finish(5))
        assertEquals(7L, owner.musicSeq)
        // Track 7 stops early: the sender hears that it ended, as for any stop.
        owner.music(null)
        assertEquals(listOf(5L, 7L), owner.ended)
    }

    @Test
    fun aMusicStartThatFailsAfterANewerLoadTookItsPlaceEndsOnlyItsOwnLoad() {
        val owner = Owner()
        owner.music(5)
        owner.music(7)
        assertFalse("the failed start lets go of nothing", owner.releaseMusic(5))
        assertEquals(7L, owner.musicSeq)
        assertEquals("the newer load still plays", listOf(5L), owner.ended)
    }

    @Test
    fun localPlaybackOrANewerCastEndsACastStillStarting() {
        val owner = Owner()
        owner.video(5)
        owner.video(6)
        owner.video(null)
        assertEquals(listOf(5L, 6L), owner.ended)
    }

    @Test
    fun aMusicCastThatReplacesAVideoCastEndsTheVideoCast() {
        val owner = Owner()
        owner.video(5)
        owner.music(8)
        owner.video(null)
        assertEquals(listOf(5L), owner.ended)
        assertEquals(8L, owner.musicSeq)
    }
}
