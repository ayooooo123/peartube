package com.peartube.app

import android.app.Application
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.job
import org.junit.Assert.assertTrue
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit

internal fun testField(owner: Any, name: String): Any =
    owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!

internal fun shutDownTestModel(
    model: AppModel,
    assertCompleted: Boolean = true,
    awaitLifecycle: Boolean = true,
) {
    model.onCleared()
    val worker = model.worker
    val bridge = testField(worker, "bridge")
    val jobs = listOf(
        "AppModel.scope" to (testField(model, "scope") as CoroutineScope).coroutineContext.job,
        "Worker.scope" to (testField(worker, "scope") as CoroutineScope).coroutineContext.job,
        "EngineBridge.writerScope" to (testField(bridge, "writerScope") as CoroutineScope).coroutineContext.job,
    )
    jobs.forEach { it.second.cancel() }
    val lifecycle = testField(worker, "lifecycle") as ExecutorCoroutineDispatcher
    lifecycle.close()
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
    while (jobs.any { !it.second.isCompleted } && System.nanoTime() < deadline) {
        shadowOf(Looper.getMainLooper()).idle()
        Thread.sleep(10)
    }
    if (assertCompleted) {
        jobs.forEach { (name, job) -> assertTrue("$name ended", job.isCompleted) }
    }
    if (awaitLifecycle) {
        val ended = (lifecycle.executor as ExecutorService).awaitTermination(10, TimeUnit.SECONDS)
        if (assertCompleted) assertTrue("the Worker.lifecycle thread ended", ended)
    }
}

internal fun withTestModel(
    app: Application = RuntimeEnvironment.getApplication(),
    assertCompleted: Boolean = true,
    block: (AppModel) -> Unit,
) {
    val model = AppModel(app)
    var failure: Throwable? = null
    try {
        block(model)
    } catch (t: Throwable) {
        failure = t
        throw t
    } finally {
        try {
            shutDownTestModel(model, assertCompleted = assertCompleted)
        } catch (t: Throwable) {
            failure?.addSuppressed(t) ?: throw t
        }
    }
}

internal fun releaseAppModelQuick(model: AppModel, onModelJob: ((Job) -> Unit)? = null) {
    model.onCleared()
    val modelJob = (testField(model, "scope") as CoroutineScope).coroutineContext.job
    modelJob.cancel()
    val worker = model.worker
    (testField(worker, "scope") as CoroutineScope).cancel()
    (testField(testField(worker, "bridge"), "writerScope") as CoroutineScope).cancel()
    (testField(worker, "lifecycle") as ExecutorCoroutineDispatcher).close()
    onModelJob?.invoke(modelJob)
}
