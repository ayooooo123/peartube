package com.peartube.app

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.lang.reflect.InvocationTargetException
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine

class DiscoverApiTest {

    private fun Any.avatarUrl(): String {
        val getter = runCatching { javaClass.getMethod("getAvatarUrl") }.getOrNull()
        assertTrue("expected avatarUrl on ${javaClass.simpleName}", getter != null)
        return getter!!.invoke(this) as String
    }

    @Test
    fun parsesCreatorAvatarUrlForAccountSyncAndDisplayFallback() {
        val external = "https://img.example.test/synthetic-avatar.jpg"
        val withProxy = DiscoverCreator.from(
            JSONObject()
                .put("id", "youtube:UCsyntheticChannel123456")
                .put("source", "youtube")
                .put("name", "Synthetic Channel")
                .put("url", "https://www.youtube.com/channel/UCsyntheticChannel123456")
                .put("channelId", "UCsyntheticChannel123456")
                .put("avatar", "/v1/discover/thumb/0123456789abcdef0123")
                .put("avatarUrl", external)
                .put("followedAt", 1763500000000L),
        )
        assertEquals("/v1/discover/thumb/0123456789abcdef0123", withProxy.avatar)
        assertEquals(external, withProxy.avatarUrl())

        val directAvatar = DiscoverCreator.from(
            JSONObject()
                .put("id", "rumble:c/synthetic")
                .put("source", "rumble")
                .put("name", "Synthetic Channel")
                .put("url", "https://rumble.com/c/synthetic")
                .put("avatar", "//img.example.test/synthetic-avatar.jpg"),
        )
        assertEquals("https://img.example.test/synthetic-avatar.jpg", directAvatar.avatar)
        assertEquals("https://img.example.test/synthetic-avatar.jpg", directAvatar.avatarUrl())

        val profile = DiscoverChannelProfile.from(
            JSONObject()
                .put("id", "youtube:UCsyntheticChannel123456")
                .put("source", "youtube")
                .put("name", "Synthetic Channel")
                .put("url", "https://www.youtube.com/channel/UCsyntheticChannel123456")
                .put("avatar", "/v1/discover/thumb/0123456789abcdef0123")
                .put("avatarUrl", external),
        )
        assertEquals("/v1/discover/thumb/0123456789abcdef0123", profile.avatar)
        assertEquals(external, profile.avatarUrl())

        val watchCreator = DiscoverWatchCreator.from(
            JSONObject()
                .put("id", "youtube:UCsyntheticChannel123456")
                .put("source", "youtube")
                .put("name", "Synthetic Channel")
                .put("url", "https://www.youtube.com/channel/UCsyntheticChannel123456")
                .put("avatar", "/v1/discover/thumb/0123456789abcdef0123")
                .put("avatarUrl", external),
        )
        assertEquals("/v1/discover/thumb/0123456789abcdef0123", watchCreator.avatar)
        assertEquals(external, watchCreator.avatarUrl())

        for (loopback in listOf(
            "http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123",
            "http://localhost:8174/v1/discover/thumb/0123456789abcdef0123",
            "http://[::1]:8174/v1/discover/thumb/0123456789abcdef0123",
            "http://[::ffff:127.0.0.1]/v1/discover/thumb/0123456789abcdef0123",
            "http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123",
            "http://0.0.0.0/v1/discover/thumb/0123456789abcdef0123",
        )) {
            val rejected = DiscoverCreator.from(
                JSONObject()
                    .put("id", "youtube:UCsyntheticChannel123456")
                    .put("source", "youtube")
                    .put("name", "Synthetic Channel")
                    .put("url", "https://www.youtube.com/channel/UCsyntheticChannel123456")
                    .put("avatarUrl", loopback),
            )
            assertEquals("loopback avatar must be dropped: $loopback", "", rejected.avatarUrl())
        }
    }

    @Test
    fun parsesDiscoverCreatorWithAvatarAndOptionalNulls() {
        val full = DiscoverCreator.from(
            JSONObject()
                .put("id", "youtube:UCSJ4gkVC6NrvII8umztf0Ow")
                .put("source", "YouTube")
                .put("handle", "@LofiGirl")
                .put("name", "Lofi Girl")
                .put("url", "https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow")
                .put("channelId", "UCSJ4gkVC6NrvII8umztf0Ow")
                .put("avatar", "/v1/discover/thumb/0123456789abcdef0123")
                .put("followedAt", 1763500000000L),
        )
        assertEquals("youtube:UCSJ4gkVC6NrvII8umztf0Ow", full.id)
        assertEquals("youtube", full.source)
        assertEquals("@LofiGirl", full.handle)
        assertEquals("Lofi Girl", full.displayName)
        assertEquals("/v1/discover/thumb/0123456789abcdef0123", full.avatar)
        assertEquals(1763500000000L, full.followedAt)
        assertTrue(full.followed)

        val sparse = DiscoverCreator.from(
            JSONObject()
                .put("id", "rumble:c/creatorone")
                .put("source", "rumble")
                .put("handle", "CreatorOne")
                .put("name", JSONObject.NULL)
                .put("avatar", JSONObject.NULL)
                .put("url", "https://rumble.com/c/CreatorOne")
                .put("followedAt", 0),
        )
        assertEquals("rumble:c/creatorone", sparse.id)
        assertEquals("CreatorOne", sparse.displayName)
        assertEquals("", sparse.avatar)
        assertEquals(0L, sparse.followedAt)
        assertFalse(sparse.followed)
    }

    @Test
    fun parsesDiscoverItemForVideoAndAudioAndHandlesNullFields() {
        val sc = DiscoverItem.from(
            JSONObject()
                .put("id", "soundcloud:9001")
                .put("source", "soundcloud")
                .put("kind", "audio")
                .put("itemId", "9001")
                .put("title", "Midnight Tape")
                .put("creatorId", "soundcloud:4242")
                .put("creatorName", "Nova Beats")
                .put("creatorUrl", "https://soundcloud.com/nova-beats")
                .put("url", "https://soundcloud.com/nova-beats/midnight-tape")
                .put("thumbnail", "/v1/discover/thumb/abcdef0123456789abcd")
                .put("duration", 185)
                .put("publishedAt", 1763640000000L)
                .put("acquireId", "sc:112233445566:s01e01")
                .put("audioOnly", true)
                .put("music", JSONObject().put("title", "Midnight Tape").put("artist", "Nova Beats"))
                .put("inLibrary", false),
        )
        assertEquals("soundcloud:9001", sc.id)
        assertEquals("soundcloud", sc.source)
        assertEquals("audio", sc.kind)
        assertEquals("Midnight Tape", sc.title)
        assertEquals("Nova Beats", sc.creatorName)
        assertEquals("/v1/discover/thumb/abcdef0123456789abcd", sc.thumbnail)
        assertEquals(185L, sc.durationSec)
        assertEquals("sc:112233445566:s01e01", sc.acquireId)
        assertTrue(sc.audioOnly)
        assertNotNull(sc.music)
        assertEquals("Nova Beats", sc.music?.artist)
        assertFalse(sc.inLibrary)

        val yt = DiscoverItem.from(
            JSONObject()
                .put("id", "youtube:nx32Ue0AAA0")
                .put("source", "youtube")
                .put("kind", "video")
                .put("itemId", "nx32Ue0AAA0")
                .put("title", "a rainy night & lofi rain")
                .put("creatorId", "youtube:UCSJ4gkVC6NrvII8umztf0Ow")
                .put("creatorName", "Lofi Girl")
                .put("creatorUrl", "https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow")
                .put("url", "https://www.youtube.com/watch?v=nx32Ue0AAA0")
                .put("thumbnail", JSONObject.NULL)
                .put("duration", JSONObject.NULL)
                .put("publishedAt", 1763492410000L)
                .put("acquireId", "clip:0123456789abcdef")
                .put("audioOnly", false)
                .put("music", JSONObject.NULL)
                .put("inLibrary", true),
        )
        assertEquals("", yt.thumbnail)
        assertNull(yt.durationSec)
        assertFalse(yt.audioOnly)
        assertNull(yt.music)
        assertTrue(yt.inLibrary)
    }

    @Test
    fun parsesDiscoverFeedWithItemsCreatorsAndPartialErrors() {
        val json = JSONObject()
            .put(
                "creators",
                JSONArray().put(
                    JSONObject()
                        .put("id", "youtube:UCSJ4gkVC6NrvII8umztf0Ow")
                        .put("source", "youtube")
                        .put("name", "Lofi Girl")
                        .put("url", "https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow")
                        .put("avatar", "/v1/discover/thumb/aaaaaaaaaaaaaaaaaaaa")
                        .put("followedAt", 1763500000000L),
                ),
            )
            .put(
                "items",
                JSONArray().put(
                    JSONObject()
                        .put("id", "youtube:nx32Ue0AAA0")
                        .put("source", "youtube")
                        .put("kind", "video")
                        .put("title", "a rainy night")
                        .put("creatorId", "youtube:UCSJ4gkVC6NrvII8umztf0Ow")
                        .put("creatorName", "Lofi Girl")
                        .put("url", "https://www.youtube.com/watch?v=nx32Ue0AAA0")
                        .put("thumbnail", "/v1/discover/thumb/bbbbbbbbbbbbbbbbbbbb")
                        .put("acquireId", "clip:1234567890abcdef")
                        .put("audioOnly", false)
                        .put("inLibrary", false),
                ),
            )
            .put(
                "errors",
                JSONArray().put(
                    JSONObject()
                        .put("creatorId", "rumble:c/creatorone")
                        .put("source", "rumble")
                        .put("name", "CreatorOne")
                        .put("message", "Rumble answered 403"),
                ),
            )
            .put("updatedAt", 1763641000000L)

        val feed = DiscoverFeed.from(json)
        assertEquals(1, feed.creators.size)
        assertEquals(1, feed.items.size)
        assertEquals(1, feed.errors.size)
        assertEquals("CreatorOne", feed.errors[0].label)
        assertEquals("Rumble answered 403", feed.errors[0].message)
        assertEquals(1763641000000L, feed.updatedAt)
    }

    @Test
    fun parsesDiscoverBrowseResultAndResolvesLoopbackThumbsSafely() {
        val json = JSONObject()
            .put("query", "lofi")
            .put("sources", JSONArray(listOf("youtube", "soundcloud", "rumble")))
            .put(
                "creators",
                JSONArray().put(
                    JSONObject()
                        .put("id", "soundcloud:9a8b7c6d5e4f")
                        .put("source", "soundcloud")
                        .put("name", "Nova Beats")
                        .put("url", "https://soundcloud.com/nova-beats")
                        .put("avatar", "/v1/providers/soundcloud/thumb/9001")
                        .put("followed", false),
                ),
            )
            .put(
                "items",
                JSONArray().put(
                    JSONObject()
                        .put("id", "soundcloud:9001")
                        .put("source", "soundcloud")
                        .put("kind", "audio")
                        .put("title", "Midnight Tape")
                        .put("creatorName", "Nova Beats")
                        .put("creatorUrl", "https://soundcloud.com/nova-beats")
                        .put("url", "https://soundcloud.com/nova-beats/midnight-tape")
                        .put("thumbnail", "/v1/providers/soundcloud/thumb/9001")
                        .put("duration", 185)
                        .put("acquireId", "sc:abcdef123456:s01e01")
                        .put("audioOnly", true),
                ),
            )
            .put(
                "errors",
                JSONArray().put(
                    JSONObject()
                        .put("source", "rumble")
                        .put("message", "Rumble answered 403"),
                ),
            )

        val browse = DiscoverBrowseResult.from(json)
        assertEquals("lofi", browse.query)
        assertEquals(listOf("youtube", "soundcloud", "rumble"), browse.sources)
        assertEquals(1, browse.creators.size)
        assertFalse(browse.creators[0].followed)
        assertEquals(1, browse.items.size)
        assertEquals("/v1/providers/soundcloud/thumb/9001", browse.items[0].thumbnail)
        assertEquals(1, browse.errors.size)
        assertEquals("Rumble", browse.errors[0].label)

        assertEquals(
            "http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123",
            resolveLoopbackThumbUrl("http://127.0.0.1:8174/", "/v1/discover/thumb/0123456789abcdef0123"),
        )
        assertEquals(
            "http://127.0.0.1:8174/v1/providers/soundcloud/thumb/9001",
            resolveLoopbackThumbUrl("http://127.0.0.1:8174", "/v1/providers/soundcloud/thumb/9001"),
        )
        assertNull(resolveLoopbackThumbUrl("http://127.0.0.1:8174", "https://i.ytimg.com/vi/abc/hqdefault.jpg"))
        assertNull(resolveLoopbackThumbUrl(null, "/v1/discover/thumb/0123456789abcdef0123"))
        assertNull(resolveLoopbackThumbUrl("http://127.0.0.1:8174", ""))
    }

    @Test
    fun matchesFollowedCreatorByIdHandleUrlOrNameForUnfollow() {
        val followed = listOf(
            DiscoverCreator(
                id = "youtube:UCBJycsmduvYEL83R_U4JriQ",
                source = "youtube",
                handle = "@mkbhd",
                name = "Marques Brownlee",
                url = "https://www.youtube.com/channel/UCBJycsmduvYEL83R_U4JriQ",
                followed = true,
            ),
        )
        val byHandle = com.peartube.app.ui.findFollowedCreator(
            creators = followed,
            id = "youtube:@mkbhd",
            url = "https://www.youtube.com/@mkbhd",
            handle = "@mkbhd",
            source = "youtube",
            name = "Marques Brownlee",
        )
        assertEquals("youtube:UCBJycsmduvYEL83R_U4JriQ", byHandle?.id)
        val missing = com.peartube.app.ui.findFollowedCreator(
            creators = followed,
            id = "youtube:@veritasium",
            url = "https://www.youtube.com/@veritasium",
            handle = "@veritasium",
            source = "youtube",
            name = "Veritasium",
        )
        assertNull(missing)
    }

    @Test
    fun loopbackApiFollowPreservesOnlyExternalAvatarUrls() = runBlocking {
        StubLoopbackServer { request ->
            if (request.path == "/v1/discover/creators") {
                JSONObject()
                    .put(
                        "creator",
                        JSONObject()
                            .put("id", "youtube:UCsyntheticChannel123456")
                            .put("source", "youtube")
                            .put("name", "Synthetic Channel")
                            .put("url", "https://www.youtube.com/channel/UCsyntheticChannel123456"),
                    )
                    .put(
                        "creators",
                        JSONArray().put(
                            JSONObject()
                                .put("id", "youtube:UCsyntheticChannel123456")
                                .put("source", "youtube")
                                .put("name", "Synthetic Channel")
                                .put("url", "https://www.youtube.com/channel/UCsyntheticChannel123456"),
                        ),
                    )
                    .toString()
            } else {
                "{}"
            }
        }.use { server ->
            val api = LoopbackApi { server.url }
            followWithAvatar(api, "https://img.example.test/synthetic-follow.jpg")
            followWithAvatar(api, "//img.example.test/protocol-relative.jpg")
            followWithAvatar(api, "http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123")
            followWithAvatar(api, "http://localhost:8174/v1/discover/thumb/0123456789abcdef0123")
            followWithAvatar(api, "http://[::1]:8174/v1/discover/thumb/0123456789abcdef0123")
            followWithAvatar(api, "http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123")
            followWithAvatar(api, "/v1/discover/thumb/0123456789abcdef0123")
            val bodies = server.requests.map { it.body }
            assertEquals(7, bodies.size)
            assertTrue(server.requests.all { it.path == "/v1/discover/creators" && it.method == "POST" })
            assertEquals("https://img.example.test/synthetic-follow.jpg", bodies[0].optString("avatarUrl"))
            assertEquals("https://img.example.test/protocol-relative.jpg", bodies[1].optString("avatarUrl"))
            for (index in 2..6) {
                assertFalse("loopback or proxy avatar must not be sent", bodies[index].has("avatarUrl"))
            }
        }
    }

    private suspend fun followWithAvatar(api: LoopbackApi, avatarUrl: String): Any? {
        val method = LoopbackApi::class.java.methods.firstOrNull { candidate ->
            candidate.name.startsWith("followDiscoverCreator-") &&
                candidate.parameterTypes.size == 7 &&
                candidate.parameterTypes[5] == String::class.java &&
                candidate.parameterTypes[6] == Continuation::class.java
        }
        assertNotNull("LoopbackApi.followDiscoverCreator should accept avatarUrl", method)
        return suspendCoroutine<Any?> { continuation ->
            val outcome = try {
                method!!.invoke(
                    api,
                    "https://www.youtube.com/channel/UCsyntheticChannel123456",
                    null,
                    "Synthetic Channel",
                    "UCsyntheticChannel123456",
                    null,
                    avatarUrl,
                    continuation,
                )
            } catch (t: InvocationTargetException) {
                continuation.resumeWithException(t.targetException)
                return@suspendCoroutine
            } catch (t: Throwable) {
                continuation.resumeWithException(t)
                return@suspendCoroutine
            }
            if (outcome !== COROUTINE_SUSPENDED) continuation.resume(outcome)
        }
    }
}

internal data class StubHttpRequest(val method: String, val path: String, val body: JSONObject)

internal class StubLoopbackServer(
    private val respond: (StubHttpRequest) -> String,
) : AutoCloseable {
    val requests = CopyOnWriteArrayList<StubHttpRequest>()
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
                    val request = StubHttpRequest(parts.getOrNull(0).orEmpty(), path, body)
                    requests += request
                    val payload = respond(request).toByteArray(Charsets.UTF_8)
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
    }, "stub-loopback-http").apply {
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
