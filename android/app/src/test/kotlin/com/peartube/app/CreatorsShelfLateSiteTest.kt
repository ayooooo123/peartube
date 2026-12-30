package com.peartube.app

import android.app.Application
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit

/** Which kept Creators shelves the phone asks for again, through AppModel's own shelf cache. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class CreatorsShelfLateSiteTest {
    @Test
    fun aShelfWithALateSiteIsAskedForAgainAfterAMinute() {
        assertTrue("a site was late", asksAgain(errorStatus = 504, ageMs = 61_000))
    }

    @Test
    fun aShelfWithALateSiteIsKeptForTheFirstMinute() {
        assertFalse(asksAgain(errorStatus = 504, ageMs = 30_000))
    }

    @Test
    fun aShelfWithAnotherErrorIsKeptAsBefore() {
        assertFalse(asksAgain(errorStatus = 502, ageMs = 61_000))
    }

    private fun asksAgain(errorStatus: Int, ageMs: Long): Boolean {
        val model = AppModel(RuntimeEnvironment.getApplication())
        try {
            model.status.value = Status(
                tracker = "",
                writer = "",
                blobs = "",
                blobBytes = 0,
                peers = 0,
                lanPeers = 0,
                routes = TrafficRoutes.Empty,
                lan = null,
                apiUrl = "http://127.0.0.1:1",
            )
            val kept = DiscoverBrowseResult.from(
                JSONObject().put(
                    "errors",
                    JSONArray().put(
                        JSONObject().put("source", "odysee").put("status", errorStatus).put("message", "No answer in 4 s"),
                    ),
                ),
            )
            val platforms = CreatorsShelfLogic.resolveConfiguredPlatforms(
                plugins = model.plugins.value,
                followedCreators = model.discoverCreators.value,
            )
            model.creatorsShelfResults.value =
                CreatorsShelfLogic.buildShelfSpecs(configuredPlatforms = platforms).associate { it.id to kept }
            AppModel::class.java.getDeclaredField("creatorsShelvesLoadedAtMs").apply { isAccessible = true }
                .setLong(model, System.currentTimeMillis() - ageMs)
            model.loadCreatorsShelves()
            return model.creatorsShelvesLoading.value
        } finally {
            shutDown(model)
        }
    }

    // As LanTvDiscoveryModelTest: ends the scopes and the worklet thread AppModel, Worker and EngineBridge own.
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
