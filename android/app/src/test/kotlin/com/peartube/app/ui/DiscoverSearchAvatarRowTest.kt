package com.peartube.app.ui

import android.app.Application
import android.os.Looper
import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import com.peartube.app.AppModel
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import com.peartube.app.LibraryCatalog
import com.peartube.app.SearchScope
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.Status
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.BufferedInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

private data class SearchStubRequest(val method: String, val path: String, val body: JSONObject)

private class SearchStubServer(
    private val browse: String,
    private val follow: String,
) : AutoCloseable {
    val requests = CopyOnWriteArrayList<SearchStubRequest>()
    private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    val url: String = "http://127.0.0.1:${socket.localPort}"
    private val running = AtomicBoolean(true)
    private val thread = Thread({
        while (running.get()) {
            try {
                socket.accept().use { client ->
                    client.soTimeout = 5000
                    val input = BufferedInputStream(client.getInputStream())
                    val requestLine = readLine(input) ?: return@use
                    var contentLength = 0
                    var chunked = false
                    while (true) {
                        val line = readLine(input) ?: break
                        if (line.isEmpty()) break
                        val separator = line.indexOf(':')
                        if (separator > 0) {
                            val name = line.substring(0, separator).trim()
                            val value = line.substring(separator + 1).trim()
                            if (name.equals("content-length", ignoreCase = true)) {
                                contentLength = value.toIntOrNull() ?: 0
                            } else if (name.equals("transfer-encoding", ignoreCase = true) &&
                                value.contains("chunked", ignoreCase = true)
                            ) {
                                chunked = true
                            }
                        }
                    }
                    val bytes = if (chunked) {
                        readChunkedBody(input)
                    } else {
                        val fixed = ByteArray(contentLength)
                        var read = 0
                        while (read < contentLength) {
                            val count = input.read(fixed, read, contentLength - read)
                            if (count < 0) break
                            read += count
                        }
                        if (read == fixed.size) fixed else fixed.copyOf(read)
                    }
                    val parts = requestLine.split(' ')
                    val path = parts.getOrNull(1)?.substringBefore('?').orEmpty()
                    val body = if (bytes.isNotEmpty()) {
                        runCatching { JSONObject(String(bytes, Charsets.UTF_8)) }.getOrElse { JSONObject() }
                    } else {
                        JSONObject()
                    }
                    val request = SearchStubRequest(parts.getOrNull(0).orEmpty(), path, body)
                    requests += request
                    val payload = when {
                        path == "/v1/discover/browse" -> browse
                        path == "/v1/discover/creators" && request.method == "POST" -> follow
                        else -> JSONObject()
                            .put("items", JSONArray())
                            .put("creators", JSONArray())
                            .put("errors", JSONArray())
                            .toString()
                    }.toByteArray(Charsets.UTF_8)
                    val out = client.getOutputStream()
                    out.write(
                        ("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
                            "Content-Length: ${payload.size}\r\nConnection: close\r\n\r\n")
                            .toByteArray(Charsets.UTF_8),
                    )
                    out.write(payload)
                    out.flush()
                }
            } catch (_: Throwable) {
                if (!running.get()) return@Thread
            }
        }
    }, "search-avatar-stub").apply {
        isDaemon = true
        start()
    }

    override fun close() {
        running.set(false)
        runCatching { socket.close() }
        thread.join(3000)
    }

    private fun readChunkedBody(input: BufferedInputStream): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        while (true) {
            val line = readLine(input) ?: break
            val size = line.substringBefore(';').trim().toIntOrNull(16) ?: break
            if (size == 0) {
                while (true) {
                    val trailer = readLine(input) ?: break
                    if (trailer.isEmpty()) break
                }
                break
            }
            val chunk = ByteArray(size)
            var read = 0
            while (read < size) {
                val count = input.read(chunk, read, size - read)
                if (count < 0) break
                read += count
            }
            out.write(chunk, 0, read)
            readLine(input)
        }
        return out.toByteArray()
    }

    private fun readLine(input: BufferedInputStream): String? {
        val line = StringBuilder()
        var last = -1
        while (true) {
            val next = input.read()
            if (next < 0) return if (line.isEmpty()) null else line.toString()
            if (next == '\n'.code) {
                if (last == '\r'.code && line.isNotEmpty()) line.setLength(line.length - 1)
                return line.toString()
            }
            line.append(next.toChar())
            last = next
        }
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DiscoverSearchAvatarRowTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val model = AppModel(activity.application)
    private val catalog = LibraryCatalog.build(emptyList())

    @Before fun offline() {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("offline") }
        model.onboardingCompleted.value = true
        model.settings.value = model.settings.value.copy(privateRouting = true)
        model.discoverCreatorsLoaded.value = true
    }

    @After fun dispose() {
        controller.pause().stop().destroy()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    private fun visible(target: androidx.compose.ui.test.SemanticsMatcher) =
        rule.onAllNodes(target).fetchSemanticsNodes().isNotEmpty()

    private fun seedAvatar(url: String) {
        ExternalImageCache.put(url, Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).asImageBitmap())
    }

    @Test fun searchCreatorRowDrawsProxyAvatarAndFollowSendsProviderAvatar() {
        val providerAvatar = "https://cdn.example.test/peertube-avatar.png"
        val proxyPath = "/v1/discover/thumb/0123456789abcdef0123"
        val browse = JSONObject()
            .put("query", "synthetic")
            .put("sources", JSONArray().put("peertube"))
            .put(
                "creators",
                JSONArray().put(
                    JSONObject()
                        .put("id", "peertube:synthetic-channel")
                        .put("source", "peertube")
                        .put("name", "Synthetic PeerTube Channel")
                        .put("handle", "@synthetic")
                        .put("url", "https://video.example.test/c/synthetic")
                        .put("avatar", proxyPath)
                        .put("avatarUrl", providerAvatar),
                ),
            )
            .put("items", JSONArray())
            .put("errors", JSONArray())
            .toString()
        val follow = JSONObject()
            .put(
                "creator",
                JSONObject()
                    .put("id", "peertube:synthetic-channel")
                    .put("source", "peertube")
                    .put("name", "Synthetic PeerTube Channel")
                    .put("url", "https://video.example.test/c/synthetic")
                    .put("avatarUrl", providerAvatar)
                    .put("followed", true),
            )
            .put("creators", JSONArray())
            .toString()
        SearchStubServer(browse, follow).use { server ->
            seedAvatar("${server.url}$proxyPath")
            model.status.value = Status.from(JSONObject().put("apiUrl", server.url))
            model.searchScope.value = SearchScope.Top
            activity.setContent { SearchScreen(model, catalog, {}, {}) }
            rule.waitForIdle()
            rule.onNode(hasSetTextAction()).performTextReplacement("@synthetic")
            rule.waitForIdle()
            rule.waitUntil(10_000) {
                shadowOf(Looper.getMainLooper()).idle()
                model.searchExternalCreators.value.isNotEmpty()
            }
            rule.waitForIdle()
            val avatars = rule.onAllNodes(hasContentDescription("Synthetic PeerTube Channel")).fetchSemanticsNodes()
            assertTrue(
                "Search top result and creator row should both draw the proxy avatar (found ${avatars.size})",
                avatars.size >= 2,
            )
            val followButton = hasText("Follow", substring = true) and hasClickAction()
            assertTrue(visible(followButton))
            rule.onAllNodes(followButton).onFirst().performClick()
            rule.waitUntil(10_000) {
                shadowOf(Looper.getMainLooper()).idle()
                server.requests.any { it.path == "/v1/discover/creators" && it.method == "POST" }
            }
            val followRequest = server.requests.first { it.path == "/v1/discover/creators" && it.method == "POST" }
            assertEquals(providerAvatar, followRequest.body.optString("avatarUrl"))
        }
    }
}
