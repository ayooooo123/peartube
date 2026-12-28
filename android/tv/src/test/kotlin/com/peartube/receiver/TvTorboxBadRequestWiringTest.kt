package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.ExternalCandidate
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.time.Duration

private class TorboxRecoveryApi : AutoCloseable {
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val pool = java.util.concurrent.Executors.newCachedThreadPool()
    val url = "http://127.0.0.1:${server.localPort}"

    @Volatile var refreshSucceeded = false
    @Volatile var refreshDirectUrl = ""
    @Volatile var refreshCalls = 0
    @Volatile var resolveCalls = 0
    val resolvedCandidateIds = java.util.concurrent.CopyOnWriteArrayList<String>()

    init {
        pool.execute {
            while (!server.isClosed) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                pool.execute { runCatching { answer(socket) } }
            }
        }
    }

    private fun answer(socket: Socket) = socket.use { sock ->
        val input = sock.getInputStream().bufferedReader(Charsets.UTF_8)
        val path = input.readLine()?.split(' ')?.getOrNull(1).orEmpty()
        var length = 0
        while (true) {
            val header = input.readLine() ?: break
            if (header.isEmpty()) break
            if (header.startsWith("Content-Length:", ignoreCase = true)) {
                length = header.substringAfter(':').trim().toIntOrNull() ?: 0
            }
        }
        val body = if (length > 0) {
            val chars = CharArray(length)
            var read = 0
            while (read < length) {
                val n = input.read(chars, read, length - read)
                if (n < 0) break
                read += n
            }
            String(chars, 0, read)
        } else {
            ""
        }
        val request = runCatching { JSONObject(body) }.getOrDefault(JSONObject())
        val response = when (path) {
            "/v1/external/refresh" -> {
                refreshCalls++
                val token = request.optString("token").ifBlank { "tok-1" }
                JSONObject()
                    .put("ok", true)
                    .put("refreshed", refreshSucceeded)
                    .put("token", token)
                    .put("streamUrl", "/v1/external/stream/$token")
                    .put("directUrl", refreshDirectUrl)
                    .put("provider", "torbox")
            }
            "/v1/external/resolve" -> {
                resolveCalls++
                val candidateId = request.optString("candidateId").ifBlank { "c2" }
                resolvedCandidateIds += candidateId
                JSONObject()
                    .put("mode", "external")
                    .put("token", "tok-$candidateId")
                    .put("streamUrl", "/v1/external/stream/tok-$candidateId")
                    .put("directUrl", "https://cdn.example/$candidateId.mkv")
                    .put("provider", "torbox")
                    .put("filename", "Movie.mkv")
                    .put("sizeBytes", 1000L)
                    .put(
                        "candidate",
                        JSONObject()
                            .put("id", candidateId)
                            .put("title", "Release $candidateId")
                            .put("kind", "magnet"),
                    )
            }
            else -> JSONObject()
        }
        val status = if (path == "/v1/external/refresh" || path == "/v1/external/resolve") {
            "200 OK"
        } else {
            "404 Not Found"
        }
        val bytes = response.toString().toByteArray(Charsets.UTF_8)
        val head = "HTTP/1.1 $status\r\nContent-Type: application/json\r\n" +
            "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        sock.getOutputStream().apply {
            write(head.toByteArray(Charsets.US_ASCII))
            write(bytes)
            flush()
        }
    }

    override fun close() {
        server.close()
        pool.shutdownNow()
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvTorboxBadRequestWiringTest {
    private val head400 =
        "failed to open source: HTTP HEAD http://127.0.0.1:42341/s/tok-1: status 400 Bad Request"

    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()

    @Suppress("UNCHECKED_CAST")
    private fun setApiUrl(model: TvModel, url: String) {
        val field = TvModel::class.java.getDeclaredField("_apiUrl").apply { isAccessible = true }
        (field.get(model) as MutableStateFlow<String?>).value = url
    }

    private fun pump(until: () -> Boolean) {
        repeat(600) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            if (until()) return
            Thread.sleep(10)
        }
    }

    private fun seedPlayback(model: TvModel, apiUrl: String): TvActivePlayback {
        val playback = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "Movie",
            streamUrl = "$apiUrl/v1/external/stream/tok-1",
            external = ActiveExternalPlayback(
                token = "tok-1",
                id = "test:movie",
                title = "Movie",
                provider = "torbox",
                fallbackCandidates = listOf(
                    ExternalCandidate(id = "c2", title = "Release c2", kind = "magnet"),
                ),
                triedCandidateIds = setOf("c1"),
                searchedForFallbacks = true,
            ),
        )
        model.seedOverlayNavStateForTest(activePlayback = playback)
        return playback
    }

    private fun newModel(): TvModel = TvModel(ctx, ReceiverWorker(ctx))

    @Test
    fun unchangedUnrefreshed400SkipsRetryAndSwitchesToAlternateSource() {
        val api = TorboxRecoveryApi()
        api.refreshSucceeded = false
        api.refreshDirectUrl = ""
        try {
            val model = newModel()
            setApiUrl(model, api.url)
            val playback = seedPlayback(model, api.url)

            model.recoverFromPlaybackError(playback, head400, resumePositionMs = 12_345L)
            pump {
                model.activePlayback.value?.let { it.sessionId != playback.sessionId && it.streamUrl == "https://cdn.example/c2.mkv" } == true
            }

            assertEquals(1, api.refreshCalls)
            assertEquals(1, api.resolveCalls)
            assertEquals(listOf("c2"), api.resolvedCandidateIds.toList())
            val active = model.activePlayback.value
            assertNotEquals(playback.sessionId, active?.sessionId)
            assertEquals("https://cdn.example/c2.mkv", active?.streamUrl)
            assertEquals("c2", active?.external?.currentCandidateId)
            assertEquals(12_345L, active?.startPositionMs)
        } finally {
            api.close()
        }
    }

    @Test
    fun unchangedUnrefreshed400WithNoAlternateExhaustsWithoutReplayingUrl() {
        val api = TorboxRecoveryApi()
        api.refreshSucceeded = false
        api.refreshDirectUrl = ""
        try {
            val model = newModel()
            setApiUrl(model, api.url)
            val playback = TvActivePlayback(
                kind = TvPlaybackKind.External,
                title = "Movie",
                streamUrl = "${api.url}/v1/external/stream/tok-1",
                external = ActiveExternalPlayback(
                    token = "tok-1",
                    id = "test:movie",
                    title = "Movie",
                    provider = "torbox",
                    fallbackCandidates = emptyList(),
                    triedCandidateIds = setOf("c1"),
                    searchedForFallbacks = true,
                ),
            )
            model.seedOverlayNavStateForTest(activePlayback = playback)

            model.recoverFromPlaybackError(playback, head400, resumePositionMs = 0L)
            pump { model.playbackRecovery.value.exhausted }

            assertEquals(1, api.refreshCalls)
            assertEquals(0, api.resolveCalls)
            val active = model.activePlayback.value
            assertEquals(playback.sessionId, active?.sessionId)
            assertEquals(playback.streamUrl, active?.streamUrl)
            assertEquals(1, active?.external?.retryAttempt)
            assertTrue(model.playbackRecovery.value.exhausted)
            assertTrue(!model.playbackRecovery.value.active)
        } finally {
            api.close()
        }
    }

    @Test
    fun refreshedLoopbackUrlRetriesOnceThenSwitchesToAlternateIfItStillFails() {
        val api = TorboxRecoveryApi()
        api.refreshSucceeded = true
        api.refreshDirectUrl = ""
        try {
            val model = newModel()
            setApiUrl(model, api.url)
            val playback = seedPlayback(model, api.url)
            val loopbackUrl = "${api.url}/v1/external/stream/tok-1"

            // The server rotated its upstream link behind the stable loopback URL: retry once.
            model.recoverFromPlaybackError(playback, head400, resumePositionMs = 5_000L)
            pump {
                model.activePlayback.value?.let { it.sessionId != playback.sessionId && it.streamUrl == loopbackUrl } == true
            }
            assertEquals(1, api.refreshCalls)
            assertEquals(0, api.resolveCalls)
            val retried = model.activePlayback.value
            assertTrue(retried != null && retried.sessionId != playback.sessionId)
            assertEquals(loopbackUrl, retried?.streamUrl)
            assertEquals(1, retried?.external?.retryAttempt)

            // The refreshed link still returns 400: advance to the next source.
            model.recoverFromPlaybackError(requireNotNull(retried), head400, resumePositionMs = 5_000L)
            pump {
                model.activePlayback.value?.let { it.sessionId != retried?.sessionId && it.streamUrl == "https://cdn.example/c2.mkv" } == true
            }
            assertEquals(1, api.refreshCalls)
            assertEquals(1, api.resolveCalls)
            assertEquals(listOf("c2"), api.resolvedCandidateIds.toList())
            val active = model.activePlayback.value
            assertNotEquals(retried?.sessionId, active?.sessionId)
            assertEquals("https://cdn.example/c2.mkv", active?.streamUrl)
            assertEquals("c2", active?.external?.currentCandidateId)
        } finally {
            api.close()
        }
    }
}
