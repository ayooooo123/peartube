package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.Settings
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/** Save to Home Relay and Save to PearTube in the TV player for a Discover video. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvDiscoverRelaySaveTest {
    private val watch = DiscoverWatchResult(
        id = "youtube:abc123def45",
        title = "Sample video",
        webpageUrl = "https://www.youtube.com/watch?v=abc123def45",
        acquireId = "clip:abcdef0123456789",
        streamUrl = "/v1/discover/stream/abc123def45",
    )

    private val model = ApplicationProvider.getApplicationContext<Context>().let { ctx ->
        Settings(tracker = "a".repeat(64)).save(File(ctx.noBackupFilesDir, "cast"))
        TvModel(ctx, ReceiverWorker(ctx), librarySearch = { emptyList() })
    }

    // The engine: it records each request line with its JSON body.
    private val engine = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    private val requests = CopyOnWriteArrayList<Pair<String, JSONObject?>>()
    private val engineThread = thread(isDaemon = true) {
        while (true) {
            val client = try { engine.accept() } catch (_: SocketException) { break }
            thread(isDaemon = true) {
                try { client.use { answer(it) } } catch (_: IOException) { return@thread }
            }
        }
    }

    private fun answer(client: Socket) {
        val input = client.getInputStream().buffered()
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            val next = input.read()
            if (next < 0) return
            head.append(next.toChar())
        }
        val length = Regex("(?im)^content-length:\\s*(\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
        val body = ByteArray(length).also { var n = 0; while (n < length) n += input.read(it, n, length - n) }
        val request = head.toString().substringBefore(" HTTP/")
        requests += request to (if (length > 0) JSONObject(String(body)) else null)
        val job = JSONObject().put("jobId", "j1").put("id", watch.acquireId).put("status", "downloading")
        val reply = when (request) {
            "POST /v1/external/save" ->
                JSONObject().put("target", "relay").put("id", watch.acquireId).put("title", watch.title).put("job", job)
            "POST /v1/acquire" -> job
            "GET /v1/jobs" -> JSONObject().put("jobs", JSONArray())
            else -> null
        }
        val out = (reply ?: JSONObject().put("error", "not in this test")).toString().toByteArray()
        val status = if (reply == null) "404 Not Found" else "200 OK"
        client.getOutputStream().apply {
            write(
                ("HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${out.size}\r\n" +
                    "Connection: close\r\n\r\n").toByteArray() + out,
            )
            flush()
        }
    }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    @Before fun useTheEngine() {
        @Suppress("UNCHECKED_CAST")
        (model.field("_apiUrl") as MutableStateFlow<String?>).value = "http://127.0.0.1:${engine.localPort}"
    }

    @After fun closeTheEngine() {
        engine.close()
        engineThread.join(3_000)
    }

    private fun saveRequests() = requests.filter { it.first == "POST /v1/external/save" || it.first == "POST /v1/acquire" }

    private fun waitForSave(): Pair<String, JSONObject?> {
        repeat(300) {
            shadowOf(Looper.getMainLooper()).idle()
            saveRequests().firstOrNull()?.let { return it }
            Thread.sleep(10)
        }
        fail("the TV sent no save request")
        error("unreachable")
    }

    @Test fun saveToHomeRelaySendsARelaySaveOfThePage() {
        model.playExternalVideoStream(watch)
        model.saveActiveExternalStream(target = "relay")
        val (request, body) = waitForSave()
        assertEquals("POST /v1/external/save", request)
        assertEquals("relay", body?.optString("target"))
        assertEquals(watch.webpageUrl, body?.optString("url"))
        assertEquals(watch.title, body?.optString("title"))
        assertTrue(requests.none { it.first == "POST /v1/acquire" })
    }

    @Test fun saveToPearTubeStillAcquiresThePageLocally() {
        model.playExternalVideoStream(watch)
        model.saveActiveExternalStream(target = "local")
        val (request, body) = waitForSave()
        assertEquals("POST /v1/acquire", request)
        assertEquals(watch.webpageUrl, body?.optJSONObject("source")?.optString("url"))
        assertTrue(requests.none { it.first == "POST /v1/external/save" })
    }
}
