package com.peartube.receiver

import android.app.Application
import android.os.Looper
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.JobListOrder
import com.peartube.app.Settings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
@LooperMode(LooperMode.Mode.PAUSED)
class TvSuspendedSaveTest {
    @get:Rule val rule = createEmptyComposeRule()

    @Test
    fun aRunningSavePollsOnlyWhileTheReceiverIsAwake() {
        val context = ApplicationProvider.getApplicationContext<Application>()
        Settings(tracker = "a".repeat(64)).save(File(context.noBackupFilesDir, "cast"))
        val worker = ReceiverWorker(context)
        val model = TvModel(context, worker)
        val clock = shadowOf(Looper.getMainLooper())
        rule.mainClock.autoAdvance = false
        val lookups = AtomicInteger()
        val submissions = AtomicInteger()
        val reads = AtomicInteger()
        val server = ServerSocket(0, 2, InetAddress.getByName("127.0.0.1"))
        val responder = thread(isDaemon = true) {
            val job = JSONObject().put("jobId", "save").put("status", "running")
            while (!server.isClosed) {
                val client = try {
                    server.accept()
                } catch (error: SocketException) {
                    if (!server.isClosed) throw error
                    break
                }
                client.use {
                    it.soTimeout = 5_000
                    val input = it.getInputStream().bufferedReader(Charsets.US_ASCII)
                    val path = input.readLine()?.split(' ')?.getOrNull(1)
                    var length = 0
                    while (true) {
                        val header = input.readLine()?.takeIf(String::isNotEmpty) ?: break
                        if (header.startsWith("Content-Length:", ignoreCase = true)) {
                            length = header.substringAfter(':').trim().toInt()
                        }
                    }
                    val reply = when (path) {
                        "/v1/acquire" -> {
                            val body = String(CharArray(length) { input.read().toChar() })
                            submissions.incrementAndGet()
                            job.put("id", JSONObject(body).getString("id")).toString()
                        }
                        // Save first checks for a job that the engine restored. This job starts on acquire.
                        "/v1/jobs" -> if (!job.has("id")) {
                            lookups.incrementAndGet()
                            """{"jobs":[]}"""
                        } else {
                            job.put("bytes", reads.incrementAndGet())
                            """{"jobs":[$job]}"""
                        }
                        else -> error("Unexpected loopback request to $path")
                    }.toByteArray()
                    val header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
                        "Content-Length: ${reply.size}\r\nConnection: close\r\n\r\n"
                    it.getOutputStream().apply { write(header.toByteArray()); write(reply); flush() }
                }
            }
        }
        fun field(name: String) = TvModel::class.java.getDeclaredField(name).apply { isAccessible = true }.get(model)
        fun expectProgress(number: Int) {
            // Drain only ready main-thread callbacks while the loopback I/O finishes. No virtual time passes.
            rule.waitUntil(5_000) {
                clock.idle()
                model.acquireJobs.value.singleOrNull()?.bytes == number.toLong()
            }
            assertEquals(number, reads.get())
        }
        // The model allocates this number on the main thread before dispatching IO. If the HTTP
        // server thread is slow, an already submitted request still fails the no-traffic assertion.
        val requests = field("jobLists") as JobListOrder
        fun expectTick(number: Int) {
            val before = requests.next
            clock.idleFor(1_999, TimeUnit.MILLISECONDS)
            assertEquals(before, requests.next)
            clock.idleFor(1, TimeUnit.MILLISECONDS)
            assertEquals(before + 1, requests.next)
            expectProgress(number)
        }
        try {
            // Supply only the engine address. Publishing a full engine startup also opens unrelated catalogs.
            @Suppress("UNCHECKED_CAST")
            val address = field("_apiUrl") as MutableStateFlow<String?>
            address.value = "http://127.0.0.1:${server.localPort}"
            worker.resume()
            model.saveExternalVideo("https://example.invalid/clip", "Sample")
            expectProgress(1)
            assertEquals("Look for restored jobs before the first save", 1, lookups.get())
            assertEquals(1, submissions.get())
            // ON: five reads in ten seconds, never two reads per tick.
            for (number in 2..6) expectTick(number)
            worker.suspend()
            val suspended = requests.next
            clock.idleFor(10, TimeUnit.SECONDS)
            assertEquals("A suspended receiver must not contact the engine", suspended, requests.next)
            assertEquals(6, reads.get())
            assertTrue(model.acquireJobs.value.single().isActive)
            worker.resume()
            expectProgress(7)
            expectTick(8)
            assertEquals("Resuming must not submit the save again", 1, submissions.get())
        } finally {
            (field("scope") as CoroutineScope).cancel()
            worker.suspend()
            server.close()
            responder.join(5_000)
        }
    }
}
