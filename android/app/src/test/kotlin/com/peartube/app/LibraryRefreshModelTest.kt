package com.peartube.app

import android.app.Application
import android.os.Looper
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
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
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn

private fun onMain() = Looper.myLooper() == Looper.getMainLooper()

/** Stands in for the engine behind Worker: a test sets how a library read and a merge plan answer. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowLibraryEngineBridge {
    @Implementation
    suspend fun call(method: String, params: JSONObject): Any? = when (method) {
        "status" -> JSONObject()
        "search" -> search()
        "accountMergePlan" -> plan(params.getJSONObject("localSnapshot"))
        else -> throw WorkerException("not in this test: $method")
    }

    companion object {
        @Volatile var search: suspend () -> JSONArray = { JSONArray() }
        @Volatile var plan: suspend (JSONObject) -> JSONObject = { JSONObject() }
    }
}

/** How a library read and an account sync reach the screen when their parsing leaves the main thread. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowLibraryEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class LibraryRefreshModelTest {
    private val engine = ShadowLibraryEngineBridge
    private val main = shadowOf(Looper.getMainLooper())

    @Before
    fun resetEngine() {
        engine.search = { library("Old") }
        engine.plan = { JSONObject() }
    }

    // A library of 10,000 titles held the main thread for half a second at each update.
    @Test
    fun theReplyIsParsedOffTheMainThreadAndUnchangedTilesStayTheSameObjects() = withModel { model ->
        val before = model.catalog.value
        val held = HeldReply(inParse = true, "Old", "New")
        engine.search = held::answer
        val read = read(model)
        until("the reply is parsed off the main thread") { held.reached.count == 0L }
        assertEquals("the old library stays on screen during the parse", listOf("Old"), titles(model))
        held.release()
        until("the read ends") { read.isCompleted }

        assertEquals(listOf("Old", "New"), titles(model))
        val after = model.catalog.value
        assertEquals(setOf("Old", "New"), after.tiles.map { it.title }.toSet())
        assertNotSame(before, after)
        assertSame(before.tiles.single(), after.tiles.single { it.title == "Old" })

        val shown = model.entries.value
        finish(read(model))
        assertSame("the same reply changes nothing", shown, model.entries.value)
        assertSame("the same reply changes nothing", after, model.catalog.value)
    }

    @Test
    fun anOlderReadThatEndsLastDoesNotReplaceTheNewerLibrary() {
        for (inParse in listOf(false, true)) withModel { model ->
            val held = HeldReply(inParse, "Stale")
            engine.search = held::answer
            val older = read(model)
            until("the older read waits (in parse: $inParse)") { held.reached.count == 0L }
            engine.search = { library("New") }
            finish(read(model))
            assertEquals(listOf("New"), titles(model))
            held.release()
            finish(older)
            assertEquals("in parse: $inParse", listOf("New"), titles(model))
        }
    }

    @Test
    fun aLibraryReadBeforeALockIsNeverShownAfterIt() = replacedLibrary { model ->
        model.vaultStatus.value = VaultStatus(configured = true, locked = true)
    }

    @Test
    fun aLibraryReadBeforeAnAccountSwitchIsNeverShownAfterIt() = replacedLibrary(::restart)

    /** A read is under way when [replace] runs: its titles must not show, and the library is read again. */
    private fun replacedLibrary(replace: (AppModel) -> Unit) {
        for (inParse in listOf(false, true)) withModel { model ->
            val held = HeldReply(inParse, "Private")
            engine.search = held::answer
            val read = read(model)
            until("the read waits (in parse: $inParse)") { held.reached.count == 0L }
            engine.search = { library("Next") }
            replace(model)
            val seen = mutableSetOf<String>()
            CoroutineScope(Dispatchers.Main.immediate).launch {
                launch { model.entries.collect { list -> list.mapTo(seen) { it.title } } }
                launch { model.catalog.collect { c -> c.tiles.mapTo(seen) { it.title } } }
            }.also { watch ->
                held.release()
                finish(read)
                assertFalse("the replaced titles show (in parse: $inParse)", "Private" in seen)
                until("the library is read again (in parse: $inParse)") { titles(model) == listOf("Next") }
                assertFalse("the replaced titles show (in parse: $inParse)", "Private" in seen)
                watch.cancel()
            }
        }
    }

    // On the TV, updates that came faster than a library read ended kept the first title off the screen.
    @Test
    fun updatesFasterThanAReadDoNotKeepNewTitlesOffTheScreen() = withModel { model ->
        engine.search = {
            Thread.sleep(40)
            library("Old", "New")
        }
        val update = Worker::class.java.getDeclaredMethod("dispatchEvent", String::class.java, JSONObject::class.java)
            .apply { isAccessible = true }
        val shownAfter = (1..400).firstOrNull {
            update.invoke(model.worker, "update", JSONObject())
            main.idleFor(Duration.ofMillis(5))
            Thread.sleep(5)
            titles(model).size == 2
        }
        assertTrue("the new title shows while updates keep coming", shownAfter != null)
    }

    @Test
    fun aFailedReadKeepsTheLibraryAndAnEmptyOneClearsIt() = withModel { model ->
        engine.search = { throw WorkerException("the peer is gone") }
        finish(read(model))
        assertEquals("the peer is gone", model.error.value)
        assertEquals(listOf("Old"), titles(model))
        assertEquals(1, model.catalog.value.tiles.size)

        engine.search = { library() }
        finish(read(model))
        assertEquals(emptyList<String>(), titles(model))
        assertEquals(0, model.catalog.value.tiles.size)
    }

    @Test
    fun anOverdueLookupStillEndsInTheListAndInTheCatalog() = withModel { model ->
        engine.search = { library("Old").apply { getJSONObject(0).put("open", true).put("swarmState", "discovering") } }
        finish(read(model))
        assertEquals("discovering", model.entries.value.single().swarmState)
        main.idleFor(Duration.ofSeconds(21))
        assertEquals("idle", model.entries.value.single().swarmState)
        assertEquals("idle", model.catalog.value.tiles.single().items.single().entry.swarmState)
        finish(read(model))
        assertEquals("a later read does not start it again", "idle", model.entries.value.single().swarmState)
    }

    @Test
    fun anAccountSyncSendsTheWholeHistoryAndBuildsItOffTheMainThread() = withModel { model ->
        val history = listOf("a:0", "b:0").associateWith { WatchProgress(it, "imdb:tt1", 60_000L, 5_400_000L, 7L) }
        model.watchHistory.value = history
        val main = CompletableDeferred<Boolean>()
        val sent = CompletableDeferred<JSONObject>()
        engine.plan = {
            main.complete(onMain())
            sent.complete(it)
            JSONObject()
        }
        finish(launch { model.syncFromAccount() })
        val snapshot = runBlocking { withTimeoutOrNull(10_000) { sent.await() } }!!
        val watched = snapshot.getJSONObject("watchHistory")
        assertEquals(history.keys, watched.keys().asSequence().toSet())
        for ((k, p) in history) assertEquals(p.accountJson().toString(), watched.getJSONObject(k).toString())
        assertTrue("the rest of the snapshot is sent too", snapshot.has("sources") && snapshot.has("networkPrefs"))
        assertFalse("the snapshot is sent off the main thread", runBlocking { main.await() })
    }

    @Test
    fun aMergePlanFromBeforeALockIsNotApplied() = replacedPlan(syncsAgain = false) { model ->
        model.vaultStatus.value = VaultStatus(configured = true, locked = true)
    }

    @Test
    fun aMergePlanFromBeforeAnAccountSwitchIsNotApplied() = replacedPlan(syncsAgain = true, ::restart)

    private fun replacedPlan(syncsAgain: Boolean, replace: (AppModel) -> Unit) = withModel { model ->
        val reached = CountDownLatch(1)
        val gate = CompletableDeferred<Unit>()
        engine.plan = {
            reached.countDown()
            gate.await()
            val put = JSONObject().put("entryKey", "old-account:0").put("positionMs", 5L).put("updatedAt", 9L)
            JSONObject().put("watchHistory", JSONObject().put("put", JSONArray().put(put)))
        }
        val sync = launch { model.syncFromAccount() }
        until("the plan is asked for") { reached.count == 0L }
        val again = CountDownLatch(1)
        engine.plan = {
            again.countDown()
            JSONObject()
        }
        replace(model)
        gate.complete(Unit)
        finish(sync)
        assertNull("the old account's record is applied", model.watchHistory.value["old-account:0"])
        if (syncsAgain) until("the account is synced again") { again.count == 0L }
    }

    /** A reply that waits for [release], either in the engine or in the middle of the app's parse. */
    private class HeldReply(private val inParse: Boolean, private vararg val titles: String) {
        val reached = CountDownLatch(1)
        private val gate = CompletableDeferred<Unit>()

        fun release() = gate.complete(Unit)

        suspend fun answer(): JSONArray {
            if (!inParse) {
                reached.countDown()
                gate.await()
                return library(*titles)
            }
            return object : JSONArray(library(*titles).toString()) {
                override fun length(): Int {
                    // A parse on the main thread must fail its test, not block it.
                    if (!onMain()) {
                        reached.countDown()
                        runBlocking { withTimeoutOrNull(10_000) { gate.await() } }
                    }
                    return super.length()
                }
            }
        }
    }

    private fun titles(model: AppModel) = model.entries.value.map { it.title }

    /** The engine starts again, as it does for another account; this engine refuses, which counts the same. */
    private fun restart(model: AppModel) =
        finish(launch { runCatching { model.worker.start(model.settings.value) } })

    private fun launch(block: suspend () -> Unit): Job = CoroutineScope(Dispatchers.Main.immediate).launch { block() }

    private fun read(model: AppModel): Job = launch {
        val refresh = AppModel::class.java.getDeclaredMethod("refresh", Continuation::class.java)
        refresh.isAccessible = true
        suspendCoroutineUninterceptedOrReturn<Any?> { refresh.invoke(model, it) }
    }

    private fun finish(job: Job) = until("the job ends") { job.isCompleted }

    private fun until(what: String, done: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!done()) {
            assertTrue(what, System.nanoTime() < deadline)
            main.idleFor(Duration.ofMillis(5))
            Thread.sleep(2)
        }
    }

    /** Runs [block] with a new model that shows the library "Old", then shuts the model down. */
    private fun withModel(block: (AppModel) -> Unit) {
        resetEngine()
        val model = AppModel(RuntimeEnvironment.getApplication())
        var failure: Throwable? = null
        try {
            until("the first start ends") { model.error.value != null }
            finish(read(model))
            assertEquals(listOf("Old"), titles(model))
            block(model)
        } catch (t: Throwable) {
            failure = t
            throw t
        } finally {
            // A cleanup failure must not hide the test's own failure.
            try {
                shutDown(model)
            } catch (t: Throwable) {
                failure?.addSuppressed(t) ?: throw t
            }
        }
    }

    /**
     * onCleared() leaves the scopes and the worklet thread that AppModel, Worker and EngineBridge own. This
     * ends each of them and checks that each one ended within a bound. Shared dispatchers stay untouched.
     */
    private fun shutDown(model: AppModel) {
        model.onCleared()
        val worker = model.worker
        val bridge = privateField(worker, "bridge")
        val jobs = listOf(
            "AppModel.scope" to (privateField(model, "scope") as CoroutineScope).coroutineContext.job,
            "Worker.scope" to (privateField(worker, "scope") as CoroutineScope).coroutineContext.job,
            "EngineBridge.writerScope" to (privateField(bridge, "writerScope") as CoroutineScope).coroutineContext.job,
        )
        jobs.forEach { it.second.cancel() }
        val lifecycle = privateField(worker, "lifecycle") as ExecutorCoroutineDispatcher
        lifecycle.close()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (jobs.any { !it.second.isCompleted } && System.nanoTime() < deadline) {
            main.idle() // children on Dispatchers.Main finish cancelling here
            Thread.sleep(10)
        }
        jobs.forEach { (name, job) -> assertTrue("$name ended", job.isCompleted) }
        assertTrue(
            "the Worker.lifecycle thread ended",
            (lifecycle.executor as ExecutorService).awaitTermination(10, TimeUnit.SECONDS),
        )
    }

    private fun privateField(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!

    private companion object {
        fun library(vararg titles: String) = JSONArray().apply {
            for (t in titles) {
                val id = "imdb:tt" + t.hashCode().toUInt().toString().padStart(10, '0')
                put(
                    JSONObject().put("key", "$t:0").put("id", id).put("title", t).put("size", 1_000L)
                        .put("sha256", "sha-$t").put("streamUrl", "").put("local", true),
                )
            }
        }
    }
}
