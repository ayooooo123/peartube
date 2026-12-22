package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.content.ContextWrapper
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.BufferingStallTracker
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.net.ConnectException
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class ReceiverAvailabilityTest {
    private val transitions = mutableListOf<Boolean>()
    private var starts = 0
    private var stops = 0

    private fun receiver(enabled: Boolean) = ReceiverAvailability(
        enabled = enabled,
        startService = { starts++ },
        stopService = { stops++ },
        onActiveChanged = { transitions.add(it) },
    )

    @Test
    fun disabledBootAndStaleServiceCallbackNeverActivate() {
        val receiver = receiver(false)
        receiver.serviceStarted()
        receiver.serviceStopped()
        assertEquals(0, starts)
        assertEquals(1, stops)
        assertFalse(receiver.backgroundAllowed)
        assertTrue(transitions.isEmpty())
    }

    @Test
    fun enabledBootWaitsForPromotionAndSharesOneLifetimeWithTheScreen() {
        val receiver = receiver(true)
        assertTrue(transitions.isEmpty())
        receiver.serviceStarted()
        receiver.serviceStarted()
        receiver.activityStarted()
        receiver.activityStopped()
        assertTrue(receiver.backgroundAllowed)
        assertEquals(0, starts)
        assertEquals(listOf(true), transitions)
        receiver.serviceStopped()
        receiver.serviceStopped()
        assertEquals(listOf(true, false), transitions)
    }

    @Test
    fun deniedStartSuspendsAtHomeAndRetriesOnlyOnReturn() {
        val receiver = receiver(true)
        receiver.activityStarted()
        assertEquals(1, starts)
        assertFalse(receiver.backgroundAllowed)
        receiver.activityStopped()
        assertEquals(listOf(true, false), transitions)
        assertTrue(receiver.keepReceiverAvailable.value)
        receiver.activityStarted()
        assertEquals(2, starts)
        receiver.serviceStarted()
        receiver.activityStopped()
        assertEquals(listOf(true, false, true), transitions)
    }

    @Test
    fun latePromotionAfterHomeResumesUntilPreferenceIsRevoked() {
        val receiver = receiver(true)
        receiver.activityStarted()
        receiver.activityStopped()
        receiver.serviceStarted()
        assertTrue(receiver.backgroundAllowed)
        receiver.setEnabled(false)
        assertFalse(receiver.backgroundAllowed)
        assertEquals(listOf(true, false, true, false), transitions)
        receiver.serviceStopped()
        receiver.serviceStarted()
        assertFalse(receiver.active)
        assertFalse(receiver.keepReceiverAvailable.value)
    }

    @Test
    fun rapidOffOnDoesNotReuseTheOldServiceOrInterruptVisiblePlayback() {
        val receiver = receiver(true)
        receiver.activityStarted()
        receiver.serviceStarted()
        receiver.setEnabled(false)
        receiver.setEnabled(false)
        assertEquals(1, stops)
        assertFalse(receiver.backgroundAllowed)
        receiver.setEnabled(true)
        receiver.setEnabled(true)
        receiver.serviceStopped()
        assertEquals(2, starts)
        assertEquals(listOf(true), transitions)
        receiver.activityStopped()
        assertFalse(receiver.active)
        receiver.serviceStarted()
        assertEquals(listOf(true, false, true), transitions)
    }

    @Test
    fun onlyTheLastVisibleActivityReleasesResourcesOnEachTripHome() {
        val receiver = receiver(false)
        repeat(3) {
            receiver.activityStarted()
            receiver.activityStarted()
            receiver.activityStopped()
            assertTrue(receiver.active)
            assertFalse(receiver.backgroundAllowed)
            receiver.activityStopped()
            assertFalse(receiver.active)
        }
        assertEquals(0, starts)
        assertEquals(listOf(true, false, true, false, true, false), transitions)
    }

    @Test
    fun suspendedTimeCannotTriggerRecoveryOrReuseThePreviousVideoHandle() = runBlocking {
        val available = MutableStateFlow(true)
        val session = ReceiverWorkletSession(storeDir = File("."), transport = object : EngineTransport {}, available = available)
        val tracker = BufferingStallTracker(startupStallMs = 5_000L)
        fun sample(time: Long) = tracker.onSample(time, buffering = true, positionMs = 0L, paused = false, seeking = false, ended = false)
        suspend fun canRead() = tracker.canSamplePlayback(available.value) { session.awaitActive() }
        assertTrue(canRead())
        assertEquals(null, sample(1_000L))
        available.value = false
        val pending = async(Dispatchers.Unconfined) { canRead() }
        try {
            assertFalse(pending.isCompleted)
            available.value = true
            assertTrue(pending.isCompleted)
            assertFalse("Recheck the player handle after Home", pending.await())
            assertTrue(canRead())
            assertEquals(null, sample(91_000L))
            assertTrue("A real stall must still trigger recovery", sample(96_000L) != null)
        } finally {
            pending.cancelAndJoin()
        }
    }
    @Test
    fun homeDuringInitDefersReceiverBindingWithoutRepeatingInit() = runBlocking {
        val available = MutableStateFlow(true)
        val calls = mutableListOf<String>()
        val transport = object : EngineTransport {
            lateinit var reply: (String) -> Unit

            override suspend fun read(onLine: (String) -> Unit) {
                reply = onLine
                awaitCancellation()
            }

            override suspend fun send(line: ByteArray) {
                val request = JSONObject(String(line, Charsets.UTF_8))
                val method = request.getString("method")
                calls.add(method)
                if (method == "init") available.value = false
                val result = JSONObject().put("deviceId", "receiver")
                reply(JSONObject().put("id", request.getLong("id")).put("result", result).toString())
            }
        }
        val session = ReceiverWorkletSession(
            storeDir = File("."),
            pickPeerDir = { File(".") },
            transport = transport,
            available = available,
        )
        val reader = launch(Dispatchers.Unconfined) { session.readLoop() }
        val opening = async(Dispatchers.Unconfined) { session.ensureStarted(name = "TV") }
        try {
            assertEquals(listOf("init"), calls)
            assertFalse(opening.isCompleted)
            available.value = true
            assertEquals(listOf("init", "receiverStart"), calls)
            assertEquals("receiver", opening.await().deviceId)

            available.value = false
            val update = async(Dispatchers.Unconfined) { session.reportState(JSONObject().put("playing", false)) }
            try {
                assertFalse(update.isCompleted)
                assertEquals(listOf("init", "receiverStart"), calls)
                available.value = true
                assertTrue(update.isCompleted)
                update.await()
                assertEquals(listOf("init", "receiverStart", "receiverReportState"), calls)
            } finally {
                update.cancelAndJoin()
            }
        } finally {
            opening.cancelAndJoin()
            reader.cancelAndJoin()
        }
    }

    @Test
    fun homeDuringEngineStartupSuspendsAtReadinessAndRejectsLateCastLoads() = runBlocking {
        val available = MutableStateFlow(false)
        val changes = mutableListOf<String>()
        val wakes = mutableListOf<Long>()
        val commands = mutableListOf<Long>()
        val session = ReceiverWorkletSession(
            storeDir = File("."),
            transport = object : EngineTransport {
                override fun suspend() { changes.add("suspend") }
                override fun resume() { changes.add("resume") }
            },
            onCommandWake = { wakes.add(it.seq) },
            available = available,
        )
        val lifecycle = launch(Dispatchers.Unconfined) { session.followAvailability() }
        val consumer = launch(Dispatchers.Unconfined) { session.commands.collect { commands.add(it.seq) } }
        fun load(seq: Long) {
            session.dispatchEvent(
                "receiverCommand",
                JSONObject().put("command", JSONObject().put("seq", seq).put("action", "load")),
            )
        }
        try {
            load(1)
            available.value = true
            load(2)
            available.value = false
            load(3)
            available.value = true
            session.activityResumed = true
            load(4)
            assertEquals(listOf("suspend", "resume", "suspend", "resume"), changes)
            assertEquals(listOf(2L), wakes)
            assertEquals(listOf(2L, 4L), commands)
        } finally {
            consumer.cancelAndJoin()
            lifecycle.cancelAndJoin()
        }
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class ReceiverAvailabilityAndroidTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()
    private val advertisers = CopyOnWriteArrayList<Thread>()
    private val traced = object : ContextWrapper(context) {
        override fun getSystemService(name: String): Any? {
            if (name == Context.NSD_SERVICE) advertisers.add(Thread.currentThread())
            return super.getSystemService(name)
        }
    }

    private fun await(what: String, done: () -> Boolean) {
        val deadline = System.nanoTime() + 5_000_000_000L
        while (!done()) {
            assertTrue(what, System.nanoTime() < deadline)
            Thread.sleep(5)
        }
    }

    @Test
    fun aNameLearnedDuringStartIsKeptAndAdvertisedOffTheMainThread() {
        val opening = CountDownLatch(1)
        val server = TvRemoteServer(traced, { JSONObject() }, {}, {})
        try {
            server.start {
                opening.await(5, TimeUnit.SECONDS)
                "Google TV"
            }
            server.updateIdentity("Living room", "receiver")
            opening.countDown()
            await("The real name must replace the default") {
                server.listeningPort != 0 && server.deviceName == "Living room" && advertisers.size == 2
            }
            assertEquals("receiver", server.deviceId)
            server.updateIdentity("Bedroom", "receiver")
            server.stop()
            await("Stop must win over the rename before it") { server.listeningPort == 0 }
            assertEquals("Bedroom", server.deviceName)
            assertFalse("Advertised on the main thread", Thread.currentThread() in advertisers)
        } finally {
            server.stop()
        }
    }

    @Test
    fun listeningNeverBlocksTheMainThreadAndTheLastRequestWins() {
        val server = TvRemoteServer(traced, { JSONObject() }, {}, {})
        try {
            repeat(3) {
                server.start { "Living room" }
                server.stop()
            }
            server.start { "Living room" }
            await("The last start must listen") { advertisers.size == 4 && server.listeningPort != 0 }
            assertFalse("Bound on the main thread", Thread.currentThread() in advertisers)
            val port = server.listeningPort
            Socket("127.0.0.1", port).close()
            server.start { "Living room" }
            server.stop()
            await("The last stop must close the port") { server.listeningPort == 0 }
            assertThrows(ConnectException::class.java) { Socket("127.0.0.1", port).close() }
        } finally {
            server.stop()
        }
    }

    @Test
    fun identityUpdatesWhileStoppedNeverBindOrAdvertise() {
        val server = TvRemoteServer(traced, { JSONObject() }, {}, {})
        try {
            server.updateIdentity("Living room", "receiver")
            await("The name must change") { server.deviceName == "Living room" }
            assertEquals(0, server.listeningPort)
            server.stop()
            server.updateIdentity("", "new-receiver")
            await("The id must change") { server.deviceId == "new-receiver" }
            assertEquals(0, server.listeningPort)
            assertEquals("Living room", server.deviceName)
            assertTrue("A stopped receiver advertised itself", advertisers.isEmpty())
        } finally {
            server.stop()
        }
    }
}
