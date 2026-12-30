package com.peartube.app

import android.app.Application
import android.os.Looper
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.cancel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.coroutines.Continuation

/** Stands in for the engine behind Worker: it answers every call and notes its name. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowTrafficEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        methods += method
        if (method == "search" && fail) throw WorkerException("no answer")
        return if (method == "search") JSONArray() else JSONObject().put("downBps", 300)
    }

    companion object {
        val methods = CopyOnWriteArrayList<String>()
        @Volatile var fail = false
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowTrafficEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class TrafficEventModelTest {
    private fun settle() = repeat(20) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
        Thread.sleep(10)
    }

    private fun field(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!

    @Test
    fun trafficReadsTheStatusAndTheLibraryOnlyEvery30Seconds() {
        val model = AppModel(RuntimeEnvironment.getApplication())
        val dispatch = Worker::class.java
            .getDeclaredMethod("dispatchEvent", String::class.java, JSONObject::class.java)
            .apply { isAccessible = true }

        fun after(event: String): Map<String, Int> {
            settle()
            ShadowTrafficEngineBridge.methods.clear()
            dispatch.invoke(model.worker, event, JSONObject())
            settle()
            return ShadowTrafficEngineBridge.methods.filter { it == "search" || it == "status" }.groupingBy { it }.eachCount()
        }

        try {
            assertEquals("a change", mapOf("status" to 1, "search" to 1), after("update"))
            assertEquals("speeds alone", mapOf("status" to 1), after("traffic"))
            assertEquals("the speed on screen", 300L, model.status.value?.downBps?.toLong())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(31))
            assertEquals("the 30 s read", mapOf("status" to 1, "search" to 1), after("traffic"))

            ShadowTrafficEngineBridge.fail = true
            after("update")
            ShadowTrafficEngineBridge.fail = false
            assertEquals("a failed read is tried again at once", mapOf("status" to 1, "search" to 1), after("traffic"))
            assertEquals(mapOf("status" to 1), after("traffic"))
        } finally {
            ShadowTrafficEngineBridge.fail = false
            model.onCleared()
            (field(model, "scope") as CoroutineScope).cancel()
            (field(model.worker, "scope") as CoroutineScope).cancel()
        }
    }
}
