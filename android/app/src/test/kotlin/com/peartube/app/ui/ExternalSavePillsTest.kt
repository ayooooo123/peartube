package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import com.peartube.app.AcquireJob
import com.peartube.app.AppModel
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalSaves
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.externalSaveKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The save pills of the external video page after its saves have finished. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ExternalSavePillsTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val model = AppModel(activity.application)
    private val watch = DiscoverWatchResult(
        id = "youtube:abc123def45",
        title = "Sample song",
        webpageUrl = "https://www.youtube.com/watch?v=abc123def45",
        acquireId = "clip:abcdef0123456789",
    )

    /** An audio save gets a music track id, not the clip id of the video. */
    private val trackId = "yt:0011223344556677889a:s01e01"

    @Before fun offline() {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("offline") }
    }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    @After fun dispose() {
        controller.pause().stop().destroy()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    private fun ExternalSaves.done(audioOnly: Boolean, libraryId: String): ExternalSaves {
        val key = externalSaveKey(watch.id, audioOnly)
        return requested(key).submitted(key, AcquireJob(jobId = key, id = libraryId, status = "done"), after = 1L)
    }

    @Suppress("UNCHECKED_CAST")
    private fun show(saves: ExternalSaves) {
        (model.field("_externalVideoWatch") as MutableStateFlow<DiscoverWatchResult?>).value = watch
        model.externalSaves.value = saves
        activity.setContent { ExternalVideoWatchScreen(model, url = watch.webpageUrl, onBack = {}) }
        rule.waitForIdle()
    }

    private fun count(target: SemanticsMatcher) = rule.onAllNodes(target).fetchSemanticsNodes().size

    // After Save audio, the page shows "In library", the label of saved tracks in the rest of the app.
    // The video itself stays unsaved, so Save video must stay.
    @Test fun finishedAudioSaveShowsInLibraryAndLeavesSaveVideo() {
        show(ExternalSaves().done(audioOnly = true, libraryId = trackId))
        assertEquals("audio pill", 1, count(hasText("In library")))
        assertEquals("video button", 1, count(hasText("Save video")))
    }

    // Both pills then read "In library", so TalkBack must tell the audio pill apart.
    @Test fun finishedVideoAndAudioSavesShowTwoPillsThatTalkBackTellsApart() {
        show(ExternalSaves().done(audioOnly = false, libraryId = watch.acquireId).done(audioOnly = true, libraryId = trackId))
        assertEquals("both pills", 2, count(hasText("In library")))
        assertEquals("audio pill label", 1, count(hasContentDescription("Audio")))
    }
}
