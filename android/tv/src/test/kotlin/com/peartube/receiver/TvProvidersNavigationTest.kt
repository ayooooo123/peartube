package com.peartube.receiver

import android.app.Application
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.ExternalSearchResult
import com.peartube.app.Settings
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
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
import java.io.File
import java.nio.file.Files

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
    fun configureProvidersButtonStopsVideoOpensProvidersAndBackReturnsHome() {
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

        // Back from Providers returns cleanly to Home root rather than previous detail route.
        assertTrue(model.navigateBack())
        assertEquals(TvTab.Home, model.navState.value.activeTab)
        assertEquals(TvRoute.Main, model.navState.value.currentRoute)
        assertFalse(model.navigateBack())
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
    fun remoteTabAndSearchStopVideoMinimizeMusicAndBackReturnsHome() {
        val model = newModel()
        var stopCalls = 0
        model.remoteVideoController = fakeVideoController {
            stopCalls += 1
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
        assertEquals(1, stopCalls)
        assertNull(model.activePlayback.value)
        assertFalse(model.musicState.value.expanded)
        assertEquals(TvTab.Providers, model.navState.value.activeTab)
        assertEquals(TvRoute.Main, model.navState.value.currentRoute)
        assertEquals(TvOverlay.None, model.navState.value.overlay)

        // Remote search during active playback stops video, minimizes music, opens Search tab, and sets query.
        model.seedOverlayNavStateForTest(
            navState = TvNavState(
                activeTab = TvTab.Discover,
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

        model.handleRemoteCommand(TvRemoteCommand(action = "search", query = "Blade Runner"))
        assertEquals(2, stopCalls)
        assertNull(model.activePlayback.value)
        assertFalse(model.musicState.value.expanded)
        assertEquals(TvTab.Search, model.navState.value.activeTab)
        assertEquals(TvRoute.Main, model.navState.value.currentRoute)
        assertEquals(TvOverlay.None, model.navState.value.overlay)
        assertEquals("Blade Runner", model.searchQuery.value)

        // Back from Search returns cleanly to Home.
        assertTrue(model.navigateBack())
        assertEquals(TvTab.Home, model.navState.value.activeTab)
        assertEquals(TvRoute.Main, model.navState.value.currentRoute)
    }

    @Test
    fun topLevelRemoteNavigationDismissesQuickActionDialogIncludingSameTab() {
        val model = newModel()
        val sampleMenu = TvQuickActionMenu(
            title = "Quick Menu Title",
            subtitle = "Actions",
            actions = listOf(TvQuickAction("Play Now", primary = true) {}),
        )
        var reopenedMenu: ((TvQuickActionMenu?) -> Unit)? = null

        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        controller.get().setContent {
            val topLevelNavTick by model.topLevelNavTick.collectAsState()
            var quickMenu by remember { mutableStateOf<TvQuickActionMenu?>(sampleMenu) }
            reopenedMenu = { quickMenu = it }
            LaunchedEffect(topLevelNavTick) {
                if (topLevelNavTick > 0L && quickMenu != null) {
                    quickMenu = null
                }
            }
            quickMenu?.let { menu ->
                TvQuickActionDialog(menu = menu, onDismiss = { quickMenu = null })
            }
        }
        rule.waitForIdle()
        rule.onNodeWithText("Quick Menu Title").assertIsDisplayed()

        // Same-tab remote navigation (already on Home) still increments topLevelNavTick and dismisses the dialog.
        model.handleRemoteCommand(TvRemoteCommand(action = "tab", value = "home"))
        rule.waitForIdle()
        rule.onNodeWithText("Quick Menu Title").assertDoesNotExist()
        assertEquals(TvTab.Home, model.navState.value.activeTab)

        // Reopen modal, then switch to Providers via remote command: modal dismisses cleanly.
        rule.runOnUiThread { reopenedMenu?.invoke(sampleMenu) }
        rule.waitForIdle()
        rule.onNodeWithText("Quick Menu Title").assertIsDisplayed()

        model.handleRemoteCommand(TvRemoteCommand(action = "tab", value = "providers"))
        rule.waitForIdle()
        rule.onNodeWithText("Quick Menu Title").assertDoesNotExist()
        assertEquals(TvTab.Providers, model.navState.value.activeTab)
        controller.destroy()
    }

    @Test
    fun coldPairedStartupPassesMountedUsbPeerStorageBeforeFirstApiOpen(): Unit = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-paired-usb-").toFile()
        val usbDir = File(tempDir, "usb-peer-seed").apply { mkdirs() }
        try {
            val calls = mutableListOf<Pair<String, JSONObject>>()
            val incoming = Channel<String>(Channel.UNLIMITED)
            val transport = object : EngineTransport {
                override suspend fun send(line: ByteArray) {
                    val req = JSONObject(String(line, Charsets.UTF_8))
                    val id = req.getInt("id")
                    val method = req.getString("method")
                    val params = req.optJSONObject("params") ?: JSONObject()
                    calls += method to params
                    val result = when (method) {
                        "init" -> JSONObject().put("ok", true)
                        "start" -> JSONObject()
                            .put("tracker", "a".repeat(64))
                            .put("channel", "a".repeat(64))
                            .put("apiUrl", "http://127.0.0.1:18500")
                        "receiverStart" -> JSONObject()
                            .put("deviceId", "tv-usb")
                            .put("apiUrl", "http://127.0.0.1:18500")
                        else -> JSONObject()
                    }
                    incoming.trySend(JSONObject().put("id", id).put("result", result).toString())
                }

                override suspend fun read(onLine: (String) -> Unit) {
                    for (line in incoming) onLine(line)
                }

                override fun suspend() {}
                override fun resume() {}
            }

            val session = ReceiverWorkletSession(
                storeDir = tempDir,
                transport = transport,
                pickPeerDir = { usbDir },
                autoRead = true,
            )
            session.ensureStarted(
                name = "Shield TV",
                openAuth = true,
                settings = Settings(tracker = "a".repeat(64)),
            )

            assertEquals(listOf("init", "start", "receiverStart"), calls.map { it.first })
            assertEquals(usbDir.path, calls[0].second.getString("peerStorage"))
            assertEquals(usbDir.path, calls[1].second.getString("peerStorage"))
            assertEquals(usbDir.path, calls[2].second.getString("peerStorage"))
            incoming.close()
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun lateUsbMountNotifiesPairedEngineWithoutRestartAndRefreshesOnAccountRestart(): Unit = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-late-usb-").toFile()
        val castDir = File(tempDir, "cast").apply { mkdirs() }
        val usbDir1 = File(tempDir, "usb-peer-1").apply { mkdirs() }
        val usbDir2 = File(tempDir, "usb-peer-2").apply { mkdirs() }
        var mountedDir = castDir
        try {
            val calls = mutableListOf<Pair<String, JSONObject>>()
            val incoming = Channel<String>(Channel.UNLIMITED)
            val transport = object : EngineTransport {
                override suspend fun send(line: ByteArray) {
                    val req = JSONObject(String(line, Charsets.UTF_8))
                    val id = req.getInt("id")
                    val method = req.getString("method")
                    val params = req.optJSONObject("params") ?: JSONObject()
                    calls += method to params
                    val result = when (method) {
                        "init" -> JSONObject().put("ok", true)
                        "start" -> JSONObject()
                            .put("tracker", "a".repeat(64))
                            .put("channel", "a".repeat(64))
                            .put("apiUrl", "http://127.0.0.1:18500")
                        "receiverStart" -> JSONObject()
                            .put("deviceId", "tv-late-usb")
                            .put("apiUrl", "http://127.0.0.1:18500")
                        else -> JSONObject()
                    }
                    incoming.trySend(JSONObject().put("id", id).put("result", result).toString())
                }

                override suspend fun read(onLine: (String) -> Unit) {
                    for (line in incoming) onLine(line)
                }

                override fun suspend() {}
                override fun resume() {}
            }

            val settings = Settings(tracker = "a".repeat(64))
            val session = ReceiverWorkletSession(
                storeDir = tempDir,
                transport = transport,
                pickPeerDir = { mountedDir },
                autoRead = true,
            )

            // Cold paired startup before USB mounts uses castDir.
            session.ensureStarted(name = "Shield TV", openAuth = true, settings = settings)
            assertTrue(session.accountModeActive)
            assertEquals(listOf("init", "start", "receiverStart"), calls.map { it.first })
            assertFalse(calls[0].second.has("peerStorage"))

            // USB mounts late while paired (even during active playback): notify engine via init without restart.
            mountedDir = usbDir1
            session.isStreaming = true
            session.ensureStarted(
                name = "Shield TV",
                openAuth = true,
                settings = settings,
                forceRefreshStorage = true,
            )
            assertEquals(listOf("init", "start", "receiverStart", "init"), calls.map { it.first })
            assertEquals(usbDir1.path, calls[3].second.getString("peerStorage"))
            val legacyDirs = calls[3].second.getJSONArray("legacyExternalStorageDirs")
            assertEquals(1, legacyDirs.length())
            assertEquals(usbDir1.path, legacyDirs.getString(0))

            // Non-forced ensureStarted is a no-op; forced refresh re-sends idempotent init without restart.
            session.ensureStarted(
                name = "Shield TV",
                openAuth = true,
                settings = settings,
                forceRefreshStorage = false,
            )
            assertEquals(4, calls.size)

            session.ensureStarted(
                name = "Shield TV",
                openAuth = true,
                settings = settings,
                forceRefreshStorage = true,
            )
            assertEquals(listOf("init", "start", "receiverStart", "init", "init"), calls.map { it.first })
            assertEquals(usbDir1.path, calls[4].second.getString("peerStorage"))

            // Subsequent account restart picks up the freshly mounted path instead of reusing a stale cached path.
            mountedDir = usbDir2
            session.startNodeAndReceiver(settings = settings, name = "Shield TV", openAuth = true)
            assertEquals(
                listOf("init", "start", "receiverStart", "init", "init", "start", "receiverStart"),
                calls.map { it.first },
            )
            assertEquals(usbDir2.path, calls[5].second.getString("peerStorage"))
            assertEquals(usbDir2.path, calls[6].second.getString("peerStorage"))
            incoming.close()
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun forcedRefreshRetriesLateUsbRecoveryAfterFirstAttemptFailureWithoutRestart(): Unit = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-retry-usb-").toFile()
        val castDir = File(tempDir, "cast").apply { mkdirs() }
        val usbDir = File(tempDir, "usb-peer-retry").apply { mkdirs() }
        var mountedDir = castDir
        var initCount = 0
        try {
            val calls = mutableListOf<Pair<String, JSONObject>>()
            val incoming = Channel<String>(Channel.UNLIMITED)
            val transport = object : EngineTransport {
                override suspend fun send(line: ByteArray) {
                    val req = JSONObject(String(line, Charsets.UTF_8))
                    val id = req.getInt("id")
                    val method = req.getString("method")
                    val params = req.optJSONObject("params") ?: JSONObject()
                    calls += method to params
                    if (method == "init") {
                        initCount += 1
                        if (initCount == 2) {
                            // First late-USB recovery attempt fails (e.g. transient destination write error).
                            incoming.trySend(
                                JSONObject()
                                    .put("id", id)
                                    .put("error", "EACCES: read-only destination")
                                    .toString(),
                            )
                            return
                        }
                    }
                    val result = when (method) {
                        "init" -> JSONObject().put("ok", true)
                        "start" -> JSONObject()
                            .put("tracker", "a".repeat(64))
                            .put("channel", "a".repeat(64))
                            .put("apiUrl", "http://127.0.0.1:18500")
                        "receiverStart" -> JSONObject()
                            .put("deviceId", "tv-retry-usb")
                            .put("apiUrl", "http://127.0.0.1:18500")
                        else -> JSONObject()
                    }
                    incoming.trySend(JSONObject().put("id", id).put("result", result).toString())
                }

                override suspend fun read(onLine: (String) -> Unit) {
                    for (line in incoming) onLine(line)
                }

                override fun suspend() {}
                override fun resume() {}
            }

            val settings = Settings(tracker = "a".repeat(64))
            val session = ReceiverWorkletSession(
                storeDir = tempDir,
                transport = transport,
                pickPeerDir = { mountedDir },
                autoRead = true,
            )

            session.ensureStarted(name = "Shield TV", openAuth = true, settings = settings)
            assertTrue(session.accountModeActive)
            assertEquals(listOf("init", "start", "receiverStart"), calls.map { it.first })

            // Late USB mount: first forced refresh fails in engine without crashing or restarting node.
            mountedDir = usbDir
            val afterFail = session.ensureStarted(
                name = "Shield TV",
                openAuth = true,
                settings = settings,
                forceRefreshStorage = true,
            )
            assertEquals("tv-retry-usb", afterFail.deviceId)
            assertEquals(listOf("init", "start", "receiverStart", "init"), calls.map { it.first })
            assertEquals(usbDir.path, calls[3].second.getString("peerStorage"))

            // Same-path forced refresh retries idempotent init recovery without restarting start or receiverStart.
            val afterRetry = session.ensureStarted(
                name = "Shield TV",
                openAuth = true,
                settings = settings,
                forceRefreshStorage = true,
            )
            assertEquals("tv-retry-usb", afterRetry.deviceId)
            assertEquals(listOf("init", "start", "receiverStart", "init", "init"), calls.map { it.first })
            assertEquals(usbDir.path, calls[4].second.getString("peerStorage"))
            assertEquals(1, calls.count { it.first == "start" })
            assertEquals(1, calls.count { it.first == "receiverStart" })

            // Even after an ok:true response (where engine may have swallowed a best-effort write error),
            // a subsequent forced refresh on the same path still retries idempotent init without restart.
            session.ensureStarted(
                name = "Shield TV",
                openAuth = true,
                settings = settings,
                forceRefreshStorage = true,
            )
            assertEquals(
                listOf("init", "start", "receiverStart", "init", "init", "init"),
                calls.map { it.first },
            )
            assertEquals(usbDir.path, calls[5].second.getString("peerStorage"))
            assertEquals(1, calls.count { it.first == "start" })
            assertEquals(1, calls.count { it.first == "receiverStart" })
            incoming.close()
        } finally {
            tempDir.deleteRecursively()
        }
    }
}
