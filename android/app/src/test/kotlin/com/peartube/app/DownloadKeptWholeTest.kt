package com.peartube.app

import android.app.Application
import android.content.ContentProvider
import android.content.ContentResolver
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Looper
import android.provider.MediaStore
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.MediaCloseReq
import com.peartube.shared.MediaOpenReq
import com.peartube.shared.MediaOpenRes
import com.peartube.shared.MediaReadReq
import com.peartube.shared.OkRes
import com.peartube.shared.PearTubeIpcCommands
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

/** "Save file to Downloads" keeps a whole film, and shows an error for an empty or a cut one. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class DownloadKeptWholeTest {
    /** The phone's Downloads list. A row is visible to the person once it is no longer pending. */
    private class Downloads(private val resolver: ContentResolver) : ContentProvider() {
        class Row(val name: String) {
            val bytes = ByteArrayOutputStream()
            @Volatile var pending = true
        }

        val rows = ConcurrentHashMap<Uri, Row>()
        private val ids = AtomicLong()

        override fun insert(uri: Uri, values: ContentValues?): Uri {
            val row = Row(values!!.getAsString(MediaStore.MediaColumns.DISPLAY_NAME))
            val item = Uri.withAppendedPath(uri, ids.incrementAndGet().toString())
            shadowOf(resolver).registerOutputStreamSupplier(item) { row.bytes }
            rows[item] = row
            return item
        }

        override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?): Int {
            val row = rows[uri] ?: return 0
            row.pending = values!!.getAsInteger(MediaStore.MediaColumns.IS_PENDING) != 0
            return 1
        }

        override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?): Int =
            if (rows.remove(uri) == null) 0 else 1

        override fun onCreate(): Boolean = true
        override fun getType(uri: Uri): String? = null
        override fun query(uri: Uri, projection: Array<String>?, selection: String?, args: Array<String>?, sort: String?): Cursor? = null
    }

    /** What the engine does for one film: its size, the bytes that it sends, and how the stream ends (null: not yet). */
    private class Film(val size: Long, val sent: Int, val ending: Long?)

    /** Film number n (its handle) sends bytes of value n. */
    private class Engine(private val films: List<Film>) : EngineTransport {
        override val supportsBinaryRpc: Boolean = true
        private val client = CompletableDeferred<(ByteArray) -> Unit>()
        private val readIds = ConcurrentHashMap<Long, Long>()

        private fun response(id: Long, body: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + body.size)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(0L)
            enc.buffer(body)
            return BareRpcWire.frame(enc.toByteArray())
        }

        private fun stream(id: Long, flags: Long, bytes: ByteArray? = null): ByteArray {
            val enc = CompactEncoder(32 + (bytes?.size ?: 0))
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or flags)
            if (bytes != null) enc.buffer(bytes)
            return BareRpcWire.frame(enc.toByteArray())
        }

        suspend fun end(handle: Long, ending: Long) = client.await()(stream(readIds.getValue(handle), ending))

        override suspend fun sendBytes(data: ByteArray) {
            val deliver = client.await()
            val dec = CompactDecoder(data, 4, data.size)
            if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
            val id = dec.uint()
            val command = dec.uint()
            dec.uint() // stream
            val body = dec.buffer()
            when (command) {
                PearTubeIpcCommands.MEDIA_OPEN -> {
                    val handle = MediaOpenReq.decode(body).key.removePrefix(KEY).toLong()
                    val size = films[handle.toInt() - 1].size
                    deliver(response(id, MediaOpenRes(handle, size, true, "video/x-matroska", "mkv", NAME).encode()))
                }
                PearTubeIpcCommands.MEDIA_READ -> {
                    val handle = MediaReadReq.decode(body).handle
                    val film = films[handle.toInt() - 1]
                    readIds[handle] = id
                    if (film.sent > 0) deliver(stream(id, BareRpcWire.STREAM_DATA, ByteArray(film.sent) { handle.toByte() }))
                    film.ending?.let { deliver(stream(id, it)) }
                }
                PearTubeIpcCommands.MEDIA_CLOSE -> {
                    MediaCloseReq.decode(body)
                    deliver(response(id, OkRes(true).encode()))
                }
            }
        }

        override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
            client.complete(onBytes)
            CompletableDeferred<Unit>().await()
        }
    }

    private lateinit var downloads: Downloads
    private lateinit var model: AppModel
    private lateinit var engine: Engine
    private var bridge: EngineBridge? = null
    private val transportScope = CoroutineScope(Dispatchers.IO)

    @Before fun setUp() {
        val app = RuntimeEnvironment.getApplication()
        downloads = Downloads(app.contentResolver)
        ShadowContentResolver.registerProviderInternal(MediaStore.AUTHORITY, downloads)
        model = AppModel(app)
    }

    @After fun dispose() {
        bridge?.let(ActiveEngineBridge::clearIf)
        transportScope.cancel()
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
    }

    private fun await(what: String, done: () -> Boolean) {
        val end = System.nanoTime() + 10_000_000_000L
        while (!done()) {
            if (System.nanoTime() > end) fail("timed out: $what; error is: ${model.error.value}")
            Thread.sleep(10)
            shadowOf(Looper.getMainLooper()).idle()
        }
    }

    private fun start(vararg films: Film) {
        engine = Engine(films.toList())
        bridge = EngineBridge(transport = engine, onEvent = { _, _ -> }).also { b ->
            transportScope.launch { b.read() }
            ActiveEngineBridge.set(b)
        }
    }

    private fun entry(key: String, listSize: Long = 0L, url: String = "", kind: String = "channel") = Entry(
        key = key, id = key, title = "Film", size = listSize, sha256 = "", local = false, streamUrl = url, sourceKind = kind,
    )

    private fun awaitEnd(key: String) = await("$key ends") { key !in model.downloads.value }

    /** Saves the one film of the engine, and waits until the download ended. */
    private fun save(film: Film, listSize: Long = 0L) {
        start(film)
        model.exportEntryToDownloads(entry(KEY + 1, listSize))
        awaitEnd(KEY + 1)
    }

    /** Saves a film from a web server that sends [body] without a length and then closes the connection. */
    private fun saveFromWeb(body: ByteArray) {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            thread(isDaemon = true) {
                server.accept().use { socket ->
                    val request = socket.getInputStream().bufferedReader()
                    while (!request.readLine().isNullOrEmpty()) Unit
                    socket.getOutputStream().write("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".toByteArray() + body)
                }
            }
            model.exportEntryToDownloads(entry("ext:1", url = "http://127.0.0.1:${server.localPort}/film", kind = "external"))
            awaitEnd("ext:1")
        }
    }

    /** Every file in Downloads: its name, its state, and its bytes. */
    private fun files(): List<String> = downloads.rows.values
        .map { "${it.name} ${if (it.pending) "pending" else "saved"} ${it.bytes.toByteArray().toList()}" }
        .sorted()

    private fun assertRefused(error: String) {
        assertEquals("no file is left", emptyList<String>(), files())
        assertEquals("Download failed: $error", model.error.value)
    }

    @Test fun anEmptyPeerFilmWithoutASizeIsAnError() {
        save(Film(size = 0L, sent = 0, ending = BareRpcWire.STREAM_END))
        assertRefused("The file is empty")
    }

    @Test fun anEmptyWebFilmWithoutASizeIsAnError() {
        saveFromWeb(ByteArray(0))
        assertRefused("The file is empty")
    }

    @Test fun aPeerFilmWithoutASizeThatClosesEarlyIsAnError() {
        save(Film(size = 0L, sent = 4, ending = BareRpcWire.STREAM_CLOSE))
        assertRefused("The download stopped early")
    }

    @Test fun aFilmShorterThanItsSizeIsAnError() {
        save(Film(size = 8L, sent = 4, ending = BareRpcWire.STREAM_END))
        assertRefused("Incomplete download (4 of 8 bytes)")
    }

    @Test fun aFilmShorterThanItsSizeInTheListIsAnError() {
        save(Film(size = 0L, sent = 4, ending = BareRpcWire.STREAM_END), listSize = 8L)
        assertRefused("Incomplete download (4 of 8 bytes)")
    }

    @Test fun aWholePeerFilmWithoutASizeIsSaved() {
        save(Film(size = 0L, sent = 4, ending = BareRpcWire.STREAM_END))
        assertEquals(listOf("$NAME saved [1, 1, 1, 1]"), files())
    }

    @Test fun aWholeWebFilmWithoutASizeIsSaved() {
        saveFromWeb(byteArrayOf(5, 5, 5))
        assertEquals(listOf("Film.mkv saved [5, 5, 5]"), files())
    }

    @Test fun aFilmWithAllItsBytesIsSavedHoweverTheStreamEnds() {
        save(Film(size = 4L, sent = 4, ending = BareRpcWire.STREAM_CLOSE))
        assertEquals(listOf("$NAME saved [1, 1, 1, 1]"), files())
    }

    @Test fun aCancelledDownloadLeavesNoFile() {
        start(Film(size = 0L, sent = 4, ending = null))
        model.exportEntryToDownloads(entry(KEY + 1))
        await("bytes arrive") { downloads.rows.values.any { it.bytes.size() == 4 } }
        model.cancelDownload(KEY + 1)
        await("the file is deleted") { downloads.rows.isEmpty() }
        assertEquals("a cancel is no error", null, model.error.value)
    }

    @Test fun aCutFilmDoesNotTouchAWholeOneWithTheSameName() {
        start(Film(size = 0L, sent = 4, ending = null), Film(size = 0L, sent = 4, ending = BareRpcWire.STREAM_END))
        model.exportEntryToDownloads(entry(KEY + 1))
        await("bytes of the first film arrive") { downloads.rows.values.any { it.bytes.size() == 4 } }
        model.exportEntryToDownloads(entry(KEY + 2))
        awaitEnd(KEY + 2)
        runBlocking { engine.end(1L, BareRpcWire.STREAM_CLOSE) }
        awaitEnd(KEY + 1)
        assertEquals("only the whole film is left", listOf("$NAME saved [2, 2, 2, 2]"), files())
    }

    private companion object {
        const val KEY = "imdb:tt000000"
        const val NAME = "film.mkv"
    }
}
