package com.peartube.app

import android.app.Application
import android.os.Looper
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.lang.reflect.InvocationTargetException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine
import kotlin.jvm.functions.Function0

/** Captures account writes while leaving every other engine call unavailable. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowDiscoverAvatarEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        if (method == "accountPut") {
            val key = params.optString("key")
            val value = params.optJSONObject("value") ?: JSONObject()
            puts += key to value
            return JSONObject().put("queued", false)
        }
        // Bulk migration reads the account before and after its writes (AccountMove.moveToAccount).
        if (method == "accountSyncStatus") return JSONObject().put("open", true).put("accountKey", "synthetic-account")
        if (method == "accountState") return JSONObject().put("raw", JSONObject()).put("tombstones", JSONObject())
        throw WorkerException("not in this test: $method")
    }

    companion object {
        val puts = CopyOnWriteArrayList<Pair<String, JSONObject>>()
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowDiscoverAvatarEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class DiscoverAvatarFlowModelTest {
    private val channelId = "UCsyntheticChannel123456"
    private val channelUrl = "https://www.youtube.com/channel/$channelId"
    private val externalAvatar = "https://yt3.googleusercontent.com/synthetic-flow-avatar=s88"
    private val loopbackAvatar = "http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123"

    @Test
    fun searchSuggestionsKeepLoopbackProxyForDisplayAndProviderAvatarForFollow() = withModel { model ->
        val browseJson = JSONObject()
            .put("query", "synthetic")
            .put("sources", JSONArray().put("youtube"))
            .put(
                "creators",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", "youtube:$channelId")
                            .put("source", "youtube")
                            .put("name", "Synthetic External")
                            .put("url", channelUrl)
                            .put("channelId", channelId)
                            .put("avatar", "/v1/discover/thumb/0123456789abcdef0123")
                            .put("avatarUrl", externalAvatar),
                    )
                    .put(
                        JSONObject()
                            .put("id", "youtube:UCsyntheticLoopback123456")
                            .put("source", "youtube")
                            .put("name", "Synthetic Loopback")
                            .put("url", "https://www.youtube.com/channel/UCsyntheticLoopback123456")
                            .put("channelId", "UCsyntheticLoopback123456")
                            .put("avatar", "/v1/discover/thumb/0123456789abcdef0124")
                            .put("avatarUrl", loopbackAvatar),
                    ),
            )
            .put("items", JSONArray())
            .put("errors", JSONArray())
            .toString()
        StubLoopbackServer { browseJson }.use { server ->
            model.status.value = Status.from(JSONObject().put("apiUrl", server.url))
            model.searchExternalVideoSources("synthetic")
            awaitMain("search suggestions arrive") {
                model.searchExternalCreators.value.size == 2 && !model.searchExternalVideosBusy.value
            }
            assertTrue(model.searchExternalCreators.value.isNotEmpty())
            val suggestions = model.searchExternalCreators.value
            assertEquals("${server.url}/v1/discover/thumb/0123456789abcdef0123", suggestions[0].avatarUrl)
            assertEquals("${server.url}/v1/discover/thumb/0123456789abcdef0124", suggestions[1].avatarUrl)
            assertEquals(externalAvatar, providerAvatarUrl(suggestions[0]))
            assertEquals("", providerAvatarUrl(suggestions[1]))
            assertEquals(externalAvatar, followAvatarUrl(suggestions[0]))
            assertEquals("", followAvatarUrl(suggestions[1]))
            assertTrue(server.requests.any { it.path == "/v1/discover/browse" })
        }
    }

    @Test
    fun bulkAccountMigrationCarriesExternalCreatorAvatar() = withModel { model ->
        ShadowDiscoverAvatarEngineBridge.puts.clear()
        val creator = DiscoverCreator.from(
            JSONObject()
                .put("id", "youtube:$channelId")
                .put("source", "youtube")
                .put("name", "Synthetic Channel")
                .put("url", channelUrl)
                .put("channelId", channelId)
                .put("avatarUrl", externalAvatar),
        )
        runBlocking { migrateLocalStateToAccountForTest(model, listOf(creator)) }
        val accountKey = "discover:youtube:$channelId"
        val write = ShadowDiscoverAvatarEngineBridge.puts.firstOrNull { it.first == accountKey }
        assertNotNull("bulk migration pushes the creator record", write)
        assertEquals(externalAvatar, write!!.second.optString("avatarUrl"))
    }

    @Test
    fun accountSnapshotCarriesOnlyExternalCreatorAvatarUrl() = withModel { model ->
        model.discoverCreators.value = listOf(
            DiscoverCreator.from(
                JSONObject()
                    .put("id", "youtube:$channelId")
                    .put("source", "youtube")
                    .put("name", "Synthetic External")
                    .put("url", channelUrl)
                    .put("channelId", channelId)
                    .put("avatarUrl", externalAvatar),
            ),
            DiscoverCreator.from(
                JSONObject()
                    .put("id", "youtube:UCsyntheticLoopback123456")
                    .put("source", "youtube")
                    .put("name", "Synthetic Loopback")
                    .put("url", "https://www.youtube.com/channel/UCsyntheticLoopback123456")
                    .put("channelId", "UCsyntheticLoopback123456")
                    .put("avatarUrl", loopbackAvatar),
            ),
        )
        val snapshot = buildAccountSnapshot(model)
        val creators = snapshot.getJSONArray("discoverCreators")
        assertEquals(2, creators.length())
        val external = creatorJson(creators, "youtube:$channelId")
        assertEquals(externalAvatar, external.optString("avatarUrl"))
        val loopback = creatorJson(creators, "youtube:UCsyntheticLoopback123456")
        assertFalse("loopback avatar must not enter the account snapshot", loopback.has("avatarUrl"))
    }

    @Test
    fun followDiscoverCreatorForwardsAndSnapshotsTheAvatarFallback() = withModel { model ->
        ShadowDiscoverAvatarEngineBridge.puts.clear()
        val followJson = JSONObject()
            .put(
                "creator",
                JSONObject()
                    .put("id", "youtube:$channelId")
                    .put("source", "youtube")
                    .put("name", "Synthetic Channel")
                    .put("url", channelUrl)
                    .put("channelId", channelId)
                    .put("followedAt", 1_763_500_000_000L)
                    .put("followed", true),
            )
            .put(
                "creators",
                JSONArray().put(
                    JSONObject()
                        .put("id", "youtube:$channelId")
                        .put("source", "youtube")
                        .put("name", "Synthetic Channel")
                        .put("url", channelUrl)
                        .put("channelId", channelId)
                        .put("followedAt", 1_763_500_000_000L)
                        .put("followed", true),
                ),
            )
            .toString()
        val feedJson = JSONObject()
            .put("items", JSONArray())
            .put("creators", JSONArray())
            .put("errors", JSONArray())
            .put("updatedAt", 0L)
            .toString()
        StubLoopbackServer { request ->
            if (request.path == "/v1/discover/creators") followJson else feedJson
        }.use { server ->
            model.status.value = Status.from(JSONObject().put("apiUrl", server.url))
            followWithAvatar(
                model = model,
                input = channelUrl,
                name = "Synthetic Channel",
                source = "youtube",
                channelId = channelId,
                handle = null,
                avatarUrl = externalAvatar,
            )
            val accountKey = "discover:youtube:$channelId"
            awaitMain("follow payload and account write") {
                server.requests.any { it.path == "/v1/discover/creators" && it.method == "POST" } &&
                    ShadowDiscoverAvatarEngineBridge.puts.any { it.first == accountKey } &&
                    !model.discoverFollowBusy.value
            }
            val followRequest = server.requests.firstOrNull { it.path == "/v1/discover/creators" && it.method == "POST" }
            assertNotNull("follow request reaches the loopback API", followRequest)
            assertEquals(externalAvatar, followRequest!!.body.optString("avatarUrl"))
            val accountWrite = ShadowDiscoverAvatarEngineBridge.puts.firstOrNull { it.first == accountKey }
            assertNotNull("follow writes the account creator record", accountWrite)
            assertEquals(externalAvatar, accountWrite!!.second.optString("avatarUrl"))
        }
    }

    @Test
    fun restoringDiscoverPlanForwardsCreatorAvatarUrl() = withModel { model ->
        val plan = AccountDiscoverMergePlan.from(
            JSONObject().put(
                "follow",
                JSONArray().put(
                    JSONObject()
                        .put("source", "youtube")
                        .put("id", "youtube:$channelId")
                        .put("name", "Synthetic Channel")
                        .put("url", channelUrl)
                        .put("channelId", channelId)
                        .put("avatarUrl", externalAvatar)
                        .put("addedAt", 1_763_500_000_000L),
                ),
            ),
        )
        StubLoopbackServer { request ->
            if (request.path == "/v1/discover/creators") {
                JSONObject().put("creators", JSONArray()).toString()
            } else {
                JSONObject().put("items", JSONArray()).put("creators", JSONArray()).toString()
            }
        }.use { server ->
            model.status.value = Status.from(JSONObject().put("apiUrl", server.url))
            runBlocking { applyRemoteDiscoverPlan(model, plan) }
            val followRequest = server.requests.firstOrNull { it.path == "/v1/discover/creators" && it.method == "POST" }
            assertNotNull("restore follows the remote creator", followRequest)
            assertEquals(externalAvatar, followRequest!!.body.optString("avatarUrl"))
        }
    }

    private fun followWithAvatar(
        model: AppModel,
        input: String,
        name: String?,
        source: String?,
        channelId: String?,
        handle: String?,
        avatarUrl: String?,
    ) {
        val method = AppModel::class.java.methods.firstOrNull { candidate ->
            candidate.name == "followDiscoverCreator" &&
                candidate.parameterTypes.size == 7 &&
                candidate.parameterTypes[5] == String::class.java &&
                candidate.parameterTypes[6] == Function0::class.java
        }
        assertNotNull("AppModel.followDiscoverCreator should accept avatarUrl", method)
        method!!.invoke(model, input, name, source, channelId, handle, avatarUrl, null)
    }

    private fun providerAvatarUrl(suggestion: CreatorSuggestion): String? {
        val getter = suggestion.javaClass.methods.firstOrNull { it.name == "getProviderAvatarUrl" }
        assertNotNull("CreatorSuggestion should keep the provider avatar URL separately", getter)
        return getter!!.invoke(suggestion) as String?
    }

    private fun followAvatarUrl(suggestion: CreatorSuggestion): String {
        val getter = suggestion.javaClass.methods.firstOrNull { it.name == "getFollowAvatarUrl" }
        assertNotNull("CreatorSuggestion should expose the provider avatar URL for Follow", getter)
        return getter!!.invoke(suggestion) as String
    }

    private suspend fun migrateLocalStateToAccountForTest(model: AppModel, creators: List<DiscoverCreator>) {
        val method = AppModel::class.java.declaredMethods.firstOrNull { candidate ->
            candidate.name == "migrateLocalStateToAccount" &&
                candidate.parameterTypes.size == 7 &&
                candidate.parameterTypes[0] == List::class.java &&
                candidate.parameterTypes[1] == Map::class.java &&
                candidate.parameterTypes[2] == List::class.java &&
                candidate.parameterTypes[3] == List::class.java &&
                candidate.parameterTypes[4] == SoulseekPeerSettings::class.java
        }
        assertNotNull("AppModel.migrateLocalStateToAccount should push local creators", method)
        method!!.isAccessible = true
        suspendCoroutine<Any?> { continuation ->
            val outcome = try {
                method.invoke(
                    model,
                    emptyList<Any>(),
                    emptyMap<String, Any>(),
                    creators,
                    emptyList<Any>(),
                    SoulseekPeerSettings(),
                    null,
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

    private fun buildAccountSnapshot(model: AppModel): JSONObject {
        val method = runCatching { AppModel::class.java.getDeclaredMethod("buildAccountLocalSnapshot") }.getOrNull()
        assertNotNull("AppModel.buildAccountLocalSnapshot should exist", method)
        method!!.isAccessible = true
        return method.invoke(model) as JSONObject
    }

    private suspend fun applyRemoteDiscoverPlan(model: AppModel, plan: AccountDiscoverMergePlan) {
        val method = runCatching {
            AppModel::class.java.getDeclaredMethod(
                "applyRemoteDiscoverCreatorsPlan",
                AccountDiscoverMergePlan::class.java,
                Continuation::class.java,
            )
        }.getOrNull()
        assertNotNull("AppModel.applyRemoteDiscoverCreatorsPlan should exist", method)
        method!!.isAccessible = true
        suspendCoroutine<Any?> { continuation ->
            val outcome = try {
                method.invoke(model, plan, continuation)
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

    private fun creatorJson(creators: JSONArray, id: String): JSONObject {
        for (index in 0 until creators.length()) {
            val creator = creators.optJSONObject(index) ?: continue
            if (creator.optString("id") == id) return creator
        }
        throw AssertionError("creator $id is missing from snapshot")
    }

    private fun withModel(block: (AppModel) -> Unit) {
        val model = AppModel(RuntimeEnvironment.getApplication())
        var failure: Throwable? = null
        try {
            block(model)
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

    private fun awaitMain(label: String, cond: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!cond() && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
        assertTrue(label, cond())
    }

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
