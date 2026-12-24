package com.peartube.app

import java.lang.reflect.Proxy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VaultPromptAttemptTest {
    // The prompt attempt seam is looked up reflectively so this test still compiles on a revision
    // without it and fails by assertion there instead of a compile error.
    private fun type(name: String): Class<*> {
        val cls = runCatching { Class.forName("com.peartube.app.$name") }.getOrNull()
        assertNotNull("com.peartube.app.$name is missing: nothing settles a vault prompt that never calls back", cls)
        return cls!!
    }

    private class Failure(val message: String, val retryOnResume: Boolean)

    /** A BiometricPrompt host whose authenticate() never calls back, like androidx's silent returns. */
    private inner class Harness {
        var canShow = true
        var hidden = false
        var shown = 0
        var cancelled = 0
        val successes = ArrayList<String>()
        val failures = ArrayList<Failure>()
        private val pending = ArrayList<() -> Unit>()
        private val failureType = type("VaultPromptFailure")

        private val host: Any = Proxy.newProxyInstance(
            javaClass.classLoader,
            arrayOf(type("VaultPromptHost")),
        ) { proxy, method, args ->
            when (method.name) {
                "canShowPrompt" -> canShow
                "isPromptHidden" -> hidden
                "show" -> {
                    shown++
                    null
                }
                "cancel" -> {
                    cancelled++
                    null
                }
                "postDelayed" -> {
                    @Suppress("UNCHECKED_CAST")
                    pending += args!![1] as () -> Unit
                    null
                }
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.get(0)
                else -> "FakeVaultPromptHost"
            }
        }

        private val finish: () -> String = { "vmk" }
        private val onSuccess: (Any?) -> Unit = { successes += it as String }
        private val onFailure: (Any?) -> Unit = { f ->
            failures += Failure(
                f!!.javaClass.getMethod("getMessage").invoke(f) as String,
                f.javaClass.getMethod("getRetryOnResume").invoke(f) as Boolean,
            )
        }
        private val attempt: Any = type("VaultPromptAttempt").constructors.single()
            .newInstance(host, finish, onSuccess, onFailure)

        private fun call(name: String, vararg args: Any?) {
            attempt.javaClass.methods.first { it.name == name && it.parameterCount == args.size }
                .invoke(attempt, *args)
        }

        fun start() = call("start")

        fun succeeded() = call("succeeded")

        fun stopped() = call("stopped")

        fun failed(message: String) = call(
            "failed",
            failureType.getConstructor(String::class.java, Boolean::class.javaPrimitiveType).newInstance(message, false),
        )

        fun runPending() {
            val due = pending.toList()
            pending.clear()
            due.forEach { it() }
        }
    }

    @Test
    fun promptThatNeverAppearsEndsRetryableInsteadOfWaitingForever() {
        val h = Harness()
        // androidx returns from authenticate() without a callback; our window keeps focus.
        h.hidden = true
        h.start()
        h.runPending()

        assertEquals(1, h.failures.size)
        assertFalse(h.failures.single().retryOnResume)
        assertEquals(1, h.cancelled)

        h.succeeded()
        assertTrue(h.successes.isEmpty())
    }

    @Test
    fun activityStoppedMidPromptCancelsItAndAsksToPromptAgainOnResume() {
        val h = Harness()
        h.start()
        h.stopped()

        assertEquals(1, h.failures.size)
        assertTrue(h.failures.single().retryOnResume)
        assertEquals(1, h.cancelled)

        // The library delivers ERROR_CANCELED (or a stale success) once the activity starts again.
        h.failed("Fingerprint operation canceled.")
        h.succeeded()
        assertEquals(1, h.failures.size)
        assertTrue(h.successes.isEmpty())
    }

    @Test
    fun startWhileFragmentStateIsSavedWaitsForResumeInsteadOfCallingAuthenticate() {
        val h = Harness()
        h.canShow = false
        h.start()

        assertEquals(0, h.shown)
        assertEquals(1, h.failures.size)
        assertTrue(h.failures.single().retryOnResume)
    }

    @Test
    fun visiblePromptKeepsWaitingAndThenDeliversTheKeyOnce() {
        val h = Harness()
        h.hidden = false
        h.start()
        repeat(3) { h.runPending() }
        assertTrue(h.failures.isEmpty())

        h.succeeded()
        h.succeeded()
        h.runPending()

        assertEquals(listOf("vmk"), h.successes)
        assertTrue(h.failures.isEmpty())
        assertEquals(0, h.cancelled)
    }
}
