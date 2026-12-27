package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Calls a public method by name. A missing one fails the test, so the test also compiles on code without it. */
internal fun Any.call(name: String, vararg args: Any?): Any? {
    val method = javaClass.methods.firstOrNull { it.name == name && it.parameterCount == args.size }
    assertNotNull("${javaClass.simpleName} has no $name", method)
    return method!!.invoke(this, *args)
}

/** ExternalConfigReads by name, for the same reason. */
private class Reads {
    private val target = runCatching { Class.forName("com.peartube.app.ExternalConfigReads") }.getOrNull()
        .also { assertNotNull("the app orders the config reads", it) }!!
        .getConstructor().newInstance()

    val config get() = target.call("getConfig") as ExternalStreamingConfig?
    val error get() = target.call("getError") as String?

    fun begin(owner: Any): Any = target.call("begin", owner)!!
    fun end(read: Any) = target.call("end", read)
    fun changed() = target.call("changed")
    fun apply(read: Any, owner: Any?, reply: ExternalStreamingConfig) = target.call("apply", read, owner, reply) as Boolean
    fun needsRead(owner: Any?) = target.call("needsRead", owner) as Boolean
    fun fail(owner: Any, address: String, text: String) = target.call("fail", owner, address, text)
    fun clearError() = target.call("clearError")
}

class ExternalConfigReadsTest {
    private val reads = Reads()

    private fun config(url: String) = ExternalStreamingConfig(homeRelay = ExternalHomeRelayConfig(url = url))

    @Test
    fun theNewestReadWinsInEveryOrderOfAnswers() {
        for (order in listOf("abc", "acb", "bac", "bca", "cab", "cba")) {
            val reads = Reads()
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
