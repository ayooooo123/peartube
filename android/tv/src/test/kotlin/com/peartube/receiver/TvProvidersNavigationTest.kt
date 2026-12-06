package com.peartube.receiver

import android.app.Application
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.ExternalSearchResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvProvidersNavigationTest {
    @get:Rule
    val rule = createEmptyComposeRule()

    private fun newModel(): TvModel {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        return TvModel(ctx, ReceiverWorker(ctx))
    }

    private fun samplePlayback(): TvActivePlayback = TvActivePlayback(
        kind = TvPlaybackKind.External,
        title = "Sample Movie",
        streamUrl = "http://127.0.0.1:8176/v1/external/stream/tok1",
    )

    private fun fakeVideoController(onStop: () -> Unit): TvRemoteVideoController =
        object : TvRemoteVideoController {
            override fun play() {}
            override fun pause() {}
            override fun togglePlay() {}
            override fun seekTo(positionMs: Long) {}
            override fun skipBy(deltaMs: Long) {}
            override fun selectAudio(stream: Int) {}
            override fun selectSubtitle(stream: Int) {}
            override fun stop() = onStop()
            override fun showHud() {}
        }

    @Test
    fun configureProvidersButtonStopsVideoAndOpensProvidersTab() {
        val model = newModel()
        var stopCalls = 0
        model.remoteVideoController = fakeVideoController {
            stopCalls += 1
            model.clearActivePlayback()
        }
        model.seedOverlayNavStateForTest(
            navState = TvNavState(
                activeTab = TvTab.Discover,
                backStack = listOf(TvRoute.Main, TvRoute.TitleDetail(imdbId = "tt0133093", type = "movie")),
                overlay = TvOverlay.SourcesPicker,
            ),
            activePlayback = samplePlayback(),
            externalSearchState = TvExternalSearchState(
                target = TvExternalSourcesTarget(id = "imdb:tt0133093", imdbId = "tt0133093", title = "The Matrix"),
                busy = false,
                result = ExternalSearchResult(id = "imdb:tt0133093", imdbId = "tt0133093"),
            ),
        )

        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        controller.get().setContent {
            TvSourcesPickerOverlay(model = model)
        }
        rule.waitForIdle()

        rule.onNodeWithText("Configure Providers").performClick()
        rule.waitForIdle()

        assertEquals(1, stopCalls)
        assertNull(model.activePlayback.value)
        assertEquals(TvTab.Providers, model.navState.value.activeTab)
        assertEquals(TvRoute.Main, model.navState.value.currentRoute)
        assertEquals(TvOverlay.None, model.navState.value.overlay)
        assertNull(model.externalSearchState.value.target)
        controller.destroy()
    }

    @Test
    fun openProviderSettingsClearsPlaybackFallbackAndMinimizesExpandedMusic() {
        val model = newModel()
        model.seedOverlayNavStateForTest(
            navState = TvNavState(
                activeTab = TvTab.Home,
                backStack = listOf(TvRoute.Main, TvRoute.TitleDetail(imdbId = "tt0133093", type = "movie")),
                overlay = TvOverlay.SourcesPicker,
            ),
            activePlayback = samplePlayback(),
            musicState = TvMusicPlayerState(
                trackTitle = "Night Drive",
                isCast = true,
                expanded = true,
            ),
            externalSearchState = TvExternalSearchState(
                target = TvExternalSourcesTarget(id = "imdb:tt0133093", imdbId = "tt0133093", title = "The Matrix"),
                busy = false,
                error = "No configured indexers",
            ),
        )

        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        controller.get().setContent {
            TvSourcesPickerOverlay(model = model)
        }
        rule.waitForIdle()

        rule.onNodeWithText("Open Provider Settings").performClick()
        rule.waitForIdle()

        assertNull(model.activePlayback.value)
        assertFalse(model.musicState.value.expanded)
        assertEquals(TvTab.Providers, model.navState.value.activeTab)
        assertEquals(TvRoute.Main, model.navState.value.currentRoute)
        assertEquals(TvOverlay.None, model.navState.value.overlay)
        controller.destroy()
    }

    @Test
    fun remoteTabProvidersStopsActiveVideoAndMinimizesMusic() {
        val model = newModel()
        var stopped = false
        model.remoteVideoController = fakeVideoController {
            stopped = true
            model.clearActivePlayback()
        }
        model.seedOverlayNavStateForTest(
            navState = TvNavState(
                activeTab = TvTab.Home,
                backStack = listOf(TvRoute.Main, TvRoute.TitleDetail(imdbId = "tt0133093")),
                overlay = TvOverlay.SourcesPicker,
            ),
            activePlayback = samplePlayback(),
            musicState = TvMusicPlayerState(
                trackTitle = "Night Drive",
                isCast = true,
                expanded = true,
            ),
        )

        model.handleRemoteCommand(TvRemoteCommand(action = "tab", value = "providers"))

        assertTrue(stopped)
        assertNull(model.activePlayback.value)
        assertFalse(model.musicState.value.expanded)
        assertEquals(TvTab.Providers, model.navState.value.activeTab)
        assertEquals(TvRoute.Main, model.navState.value.currentRoute)
        assertEquals(TvOverlay.None, model.navState.value.overlay)
    }
}
