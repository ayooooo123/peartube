package com.peartube.app

import android.app.Application
import android.content.Context
import android.os.Looper
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.coroutines.Continuation

/** Stands in for mDNS: the test hands AppModel each TV record discovery resolves. */
@Implements(value = LanTvCastClient::class, isInAndroidSdk = false)
class ShadowLanTvDiscovery {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun startDiscovery(context: Context, onFound: (LanTvCastDevice) -> Unit): () -> Unit {
        found = onFound
        return {}
    }

    companion object {
        @Volatile var found: ((LanTvCastDevice) -> Unit)? = null
    }
}

/** No engine in this test: every call fails at once. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowNoEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? =
        throw WorkerException("not in this test: $method")
}

/** What the phone lists after mDNS resolves a TV, from AppModel's discovery down to its state reads. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowLanTvDiscovery::class, ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.LanTvCastClient"],
)
class LanTvDiscoveryModelTest {
    @Before fun reset() {
        ShadowLanTvDiscovery.found = null
    }

    @Test
    fun aKilledTvsCachedRecordDoesNotReplaceTheTvThatAnswers() = withTv { livePort ->
        val live = LanTvCastDevice(id = "tv-pi", name = "PearTube TV · Pi 4", host = "127.0.0.1", port = livePort, platform = "androidtv")
        // The port of the TV process that was killed; nothing listens there now.
        val stale = live.copy(port = closedPort())
        withModel { model, found ->
            found(live)
            awaitMain("the live TV answers") { model.lanTvPreviews.value.containsKey(live.id) }
            // mDNS still holds the killed process's record and resolves it after the live one.
            found(stale)
            runMain(1_000)
            assertEquals("the phone keeps the address that answers", listOf(live), model.lanTvDevices.value)
        }
    }

    @Test
    fun theLiveRecordReplacesAStaleOneOnceItAnswers() = withTv { livePort ->
        val live = LanTvCastDevice(id = "tv-pi", name = "PearTube TV · Pi 4", host = "127.0.0.1", port = livePort, platform = "androidtv")
        val stale = live.copy(port = closedPort())
        withModel { model, found ->
            found(stale)
            runMain(500)
            assertEquals(listOf(stale), model.lanTvDevices.value)
            found(live)
            awaitMain("the live TV replaces the stale record") { model.lanTvDevices.value == listOf(live) }
        }
    }

    // A TV that answers every state read on a loopback port.
    private fun withTv(block: (Int) -> Unit) {
        ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).use { server ->
            val worker = thread(isDaemon = true) {
                while (true) {
                    val client = try { server.accept() } catch (_: SocketException) { break }
                    client.use {
                        it.getInputStream().read(ByteArray(4096))
                        val body = """{"deviceId":"tv-pi","state":{"status":"idle"}}""".toByteArray(Charsets.UTF_8)
                        val head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                        it.getOutputStream().write(head.toByteArray(Charsets.UTF_8) + body)
                        it.getOutputStream().flush()
                    }
                }
            }
            try {
                block(server.localPort)
            } finally {
                server.close()
                worker.join(3_000)
            }
        }
    }

    private fun closedPort(): Int = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }

    private fun withModel(block: (AppModel, (LanTvCastDevice) -> Unit) -> Unit) {
        val model = AppModel(RuntimeEnvironment.getApplication())
        var failure: Throwable? = null
        try {
            model.discoverLanTvDevices(force = true)
            val found = ShadowLanTvDiscovery.found
            assertNotNull("AppModel started discovery", found)
            block(model, found!!)
        } catch (t: Throwable) {
            failure = t
            throw t
        } finally {
            try {
                shutDown(model)
            } catch (t: Throwable) {
                failure?.addSuppressed(t) ?: throw t
            }
        }
    }

    // Runs the main looper for `ms`, so state reads on IO resume on Main.
    private fun runMain(ms: Long) {
        val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(ms)
        while (System.nanoTime() < end) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
    }

    private fun awaitMain(label: String, cond: () -> Boolean) {
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!cond() && System.nanoTime() < end) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
        assertTrue(label, cond())
    }

    // As StorageQueuedRefreshModelTest: ends the scopes and the worklet thread AppModel, Worker and EngineBridge own.
    private fun shutDown(model: AppModel) {
        model.onCleared()
        val worker = model.worker
        val bridge = privateField(worker, "bridge")
        val jobs = listOf(
            (privateField(model, "scope") as CoroutineScope).coroutineContext.job,
            (privateField(worker, "scope") as CoroutineScope).coroutineContext.job,
            (privateField(bridge, "writerScope") as CoroutineScope).coroutineContext.job,
        )
        jobs.forEach { it.cancel() }
        val lifecycle = privateField(worker, "lifecycle") as ExecutorCoroutineDispatcher
        lifecycle.close()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (jobs.any { !it.isCompleted } && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
        (lifecycle.executor as ExecutorService).awaitTermination(10, TimeUnit.SECONDS)
    }

    private fun privateField(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!
}
