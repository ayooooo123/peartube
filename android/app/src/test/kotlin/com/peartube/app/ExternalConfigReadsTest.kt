package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalConfigReadsTest {
    private val reads = ExternalConfigReads()

    private fun config(url: String) =
        ExternalStreamingConfig(homeRelay = ExternalHomeRelayConfig(url = url, accountCopy = AccountCopyState.ON))

    @Test
    fun theNewestReadWinsInEveryOrderOfAnswers() {
        for (order in listOf("abc", "acb", "bac", "bca", "cab", "cba")) {
            val reads = ExternalConfigReads()
            val started = "abc".associateWith { reads.begin("one") }
            order.forEach { reads.apply(started.getValue(it), "one", config(it.toString())) }
            assertEquals(order, "c", reads.config?.homeRelay?.url)
        }
    }

    @Test
    fun aDroppedReadAsksForOneNewReadOnly() {
        val old = reads.begin("one")
        reads.changed()
        assertFalse(reads.apply(old, "one", config("old")))
        reads.end(old)
        assertEquals(null, reads.config)
        assertTrue(reads.needsRead("one"))

        val next = reads.begin("one")
        assertFalse("a newer read is on the way", reads.needsRead("one"))
        assertTrue(reads.apply(next, "one", config("new")))
        reads.end(next)
        assertFalse(reads.needsRead("one"))
        assertTrue("another owner", reads.needsRead("two"))
    }

    @Test
    fun aReadOfAnotherOwnerIsDropped() {
        val read = reads.begin("one")
        assertFalse(reads.apply(read, "two", config("old")))
        assertEquals(null, reads.config)
    }

    @Test
    fun anErrorShowsOnlyForItsOwnerAndAddress() {
        fun show(owner: String, url: String) = assertTrue(reads.apply(reads.begin(owner), owner, config(url)))
        show("one", "a")
        reads.fail("one", "a", "text")
        assertEquals("text", reads.error)
        show("one", "b")
        assertEquals(null, reads.error)
        show("two", "a")
        assertEquals(null, reads.error)
        show("one", "a")
        assertEquals("text", reads.error)
        reads.clearError()
        assertEquals(null, reads.error)
    }
}
