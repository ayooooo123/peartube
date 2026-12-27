package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasParent
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import com.peartube.app.AccountCopyState
import com.peartube.app.AppModel
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.Status
import com.peartube.app.accountCopyErrorText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val LABEL = "Keep my account in sync through this relay"
private const val HELP = "Your devices can sync while the others are off. The relay cannot read your account."
private const val TURNING_OFF = "Turning off. This finishes when the relay is online."
private const val GENERAL = "That did not work. Try again."

/** The account copy switch in the Home Relay tray, against a local stand-in for the engine. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h1600dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class AccountCopySwitchTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val model = AppModel(activity.application)

    /** Null makes the config request fail. */
    @Volatile private var configReply: JSONObject? = config("off")
    @Volatile private var configReads = 0
    @Volatile private var copyStatus = "200 OK"
    @Volatile private var copyReply = JSONObject().put("accountCopy", "on")
    @Volatile private var copyGate = CountDownLatch(0)
    private val copyRequests = CopyOnWriteArrayList<String>()

    private val engine = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    private val engineThread = thread(isDaemon = true) {
        while (true) {
            val client = try { engine.accept() } catch (_: SocketException) { break }
            thread(isDaemon = true) {
                try { client.use { answer(it) } } catch (_: IOException) { return@thread }
            }
        }
    }

    private fun answer(client: Socket) {
        val input = client.getInputStream().buffered()
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            val next = input.read()
            if (next < 0) return
            head.append(next.toChar())
        }
        val length = Regex("(?im)^content-length:\\s*(\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
        val sent = ByteArray(length) { input.read().toByte() }.decodeToString()
        val (status, reply) = when (head.toString().substringBefore(" HTTP/")) {
            "GET /v1/external/config" -> {
                configReads++
                configReply?.let { "200 OK" to it }
                    ?: ("500 Internal Server Error" to JSONObject().put("error", "server text").put("code", "LOCKED"))
            }
            "POST /v1/external/account-copy" -> {
                copyRequests += sent
                copyGate.await(5, TimeUnit.SECONDS)
                copyStatus to copyReply
            }
            else -> "404 Not Found" to JSONObject().put("error", "not in this test")
        }
        val body = reply.toString().toByteArray()
        val header = "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\n" +
            "Connection: close\r\n\r\n"
        client.getOutputStream().apply {
            write(header.toByteArray() + body)
            flush()
        }
    }

    private fun config(state: String?, url: String = "https://relay.example"): JSONObject = JSONObject().put(
        "homeRelay",
        JSONObject().put("enabled", true).put("url", url).put("hasApiToken", true).apply {
            if (state != null) put("accountCopy", state)
        },
    )

    @Before fun start() {
        // The sheet reads Material resources: use the linked ones, as in SettingsRoomTest.
        val resources = File("build/intermediates/linked_resources_binary_format/debug/processDebugResources")
            .listFiles()!!.single { it.extension == "ap_" }
        activity.assets.javaClass.getMethod("addAssetPath", String::class.java).invoke(activity.assets, resources.absolutePath)
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("offline") }
    }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    @After fun dispose() {
        copyGate.countDown()
        controller.pause().stop().destroy()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
        engine.close()
        engineThread.join(3_000)
    }

    private fun openTray(config: JSONObject) {
        val apiUrl = "http://127.0.0.1:${engine.localPort}"
        // Skip the start-up loads that a new apiUrl runs.
        model.javaClass.getDeclaredField("lastLoadedApiUrl").apply { isAccessible = true }.set(model, apiUrl)
        model.status.value = Status.from(JSONObject().put("apiUrl", apiUrl))
        configReply = config
        model.externalConfig.value = ExternalStreamingConfig.from(config)
        activity.setContent {
            Column(Modifier.verticalScroll(rememberScrollState())) { ExternalStreamingSettingsSection(model) }
        }
        rule.onNodeWithText("Home Relay Handoff").performScrollTo().performClick()
        rule.waitForIdle()
        assertEquals("the tray is open", 1, count(hasText("REMOTE DOWNLOADS")))
    }

    private fun count(target: SemanticsMatcher) = rule.onAllNodes(target).fetchSemanticsNodes().size

    private fun tap() {
        rule.onNodeWithText(LABEL).performScrollTo().performClick()
    }

    private fun waitForAnswer() {
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            copyRequests.isNotEmpty() && !model.accountCopyBusy.value
        }
        rule.waitForIdle()
    }

    private fun state() = model.externalConfig.value?.homeRelay?.accountCopy

    private fun assertShown(on: Boolean) {
        val inRow = hasParent(hasText(LABEL))
        assertEquals("shown as on", if (on) 1 else 0, count(hasStateDescription("On") and inRow))
        assertEquals("shown as off", if (on) 0 else 1, count(hasStateDescription("Off") and inRow))
    }

    @Test fun olderEngineHidesTheSwitch() {
        openTray(config(null))
        assertEquals(0, count(hasText(LABEL)))
    }

    @Test fun noSavedRelayHidesTheSwitch() {
        openTray(config("off", url = ""))
        assertEquals(0, count(hasText(LABEL)))
    }

    @Test fun offShowsTheHelp() {
        openTray(config("off"))
        assertEquals(1, count(hasText(HELP)))
        assertShown(on = false)
    }

    @Test fun onShowsTheHelp() {
        openTray(config("on"))
        assertEquals(1, count(hasText(HELP)))
        assertShown(on = true)
    }

    @Test fun removingSaysSoUntilTheEngineReportsOff() {
        openTray(config("removing"))
        assertEquals(1, count(hasText(TURNING_OFF)))
        assertShown(on = false)

        configReply = config("off")
        rule.mainClock.advanceTimeBy(5_100)
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            state() == AccountCopyState.OFF
        }
        rule.waitForIdle()
        assertEquals(1, count(hasText(HELP)))
        assertShown(on = false)
    }

    @Test fun aDeletedRelayKeepsTheRowUntilTheRemovalEnds() {
        openTray(config("removing", url = ""))
        assertEquals(1, count(hasText(TURNING_OFF)))
        assertShown(on = false)
        rule.onNodeWithText(LABEL).assertIsNotEnabled()

        configReply = config("off", url = "")
        rule.waitUntil(5_000) {
            rule.mainClock.advanceTimeBy(5_100)
            rule.waitForIdle()
            state() == AccountCopyState.OFF
        }
        rule.waitForIdle()
        assertEquals(0, count(hasText(LABEL)))
    }

    @Test fun aTapDuringARemovalTurnsOnTheNewRelay() {
        openTray(config("removing"))
        rule.onNodeWithText(LABEL).assertIsEnabled()
        tap()
        waitForAnswer()
        assertEquals(true, JSONObject(copyRequests.single()).get("enabled"))
        assertShown(on = true)
        assertEquals(1, count(hasText(HELP)))
    }

    @Test fun aRefusedTapDuringARemovalKeepsRemovingAndShowsTheError() {
        openTray(config("removing"))
        copyStatus = "502 Bad Gateway"
        copyReply = JSONObject().put("error", "server text").put("code", "RELAY_UNREACHABLE")
        tap()
        waitForAnswer()
        assertEquals(true, JSONObject(copyRequests.single()).get("enabled"))
        assertEquals(1, count(hasText("The relay did not answer. Try again.")))
        assertEquals(1, count(hasText(TURNING_OFF)))
        assertShown(on = false)
    }

    @Test fun aFailedBackgroundRefreshShowsNoErrorAndTheNextOneWorks() {
        openTray(config("removing"))
        rule.waitUntil(5_000) { configReads >= 1 }
        configReply = null
        val before = configReads
        rule.waitUntil(5_000) {
            rule.mainClock.advanceTimeBy(5_100)
            rule.waitForIdle()
            configReads >= before + 2 // the first failed answer is in when the next read starts
        }
        assertEquals(null, model.accountCopyError.value)
        assertEquals(null, model.externalConfigError.value)
        assertEquals(1, count(hasText(TURNING_OFF)))

        configReply = config("off")
        rule.waitUntil(5_000) {
            rule.mainClock.advanceTimeBy(5_100)
            rule.waitForIdle()
            state() == AccountCopyState.OFF
        }
        rule.waitForIdle()
        assertEquals(1, count(hasText(HELP)))
        assertEquals(null, model.accountCopyError.value)
    }

    @Test fun twoTapsSendOneRequestAndTheSwitchWaitsForTheAnswer() {
        openTray(config("off"))
        copyGate = CountDownLatch(1)
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        rule.waitForIdle()
        rule.onNodeWithText(LABEL).assertIsNotEnabled()
        assertShown(on = false)
        tap()
        model.setAccountCopy(true) // a second tap that lands before the switch is drawn as disabled
        copyGate.countDown()
        waitForAnswer()
        assertEquals(1, copyRequests.size)
        assertEquals(true, JSONObject(copyRequests.single()).get("enabled"))
        rule.onNodeWithText(LABEL).assertIsEnabled()
        assertShown(on = true)
    }

    @Test fun turningOffShowsRemovingWhenTheEngineReportsRemoving() {
        openTray(config("on"))
        configReply = config("removing")
        copyReply = JSONObject().put("accountCopy", "removing")
        tap()
        waitForAnswer()
        assertEquals(false, JSONObject(copyRequests.single()).get("enabled"))
        assertEquals(1, count(hasText(TURNING_OFF)))
        assertShown(on = false)
    }

    @Test fun aFailedRequestKeepsTheOldStateAndShowsOnlyItsSentence() {
        openTray(config("off"))
        copyStatus = "409 Conflict"
        copyReply = JSONObject().put("error", "server text").put("code", "OTHER_ACCOUNT")
        tap()
        waitForAnswer()
        assertEquals(1, count(hasText("This relay already keeps another account.")))
        assertEquals(0, count(hasText("server text")))
        assertShown(on = false)
        rule.onNodeWithText(LABEL).assertIsEnabled()

        copyStatus = "500 Internal Server Error"
        copyReply = JSONObject().put("error", "server text").put("code", "SOMETHING_NEW")
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 2 }
        waitForAnswer()
        assertEquals(1, count(hasText(GENERAL)))
        assertEquals(0, count(hasText("This relay already keeps another account.")))
        assertShown(on = false)
    }

    @Test fun anAnswerWithoutAKnownStateKeepsTheOldState() {
        openTray(config("off"))
        copyReply = JSONObject()
        tap()
        waitForAnswer()
        assertEquals(1, count(hasText(GENERAL)))
        assertShown(on = false)
    }

    @Test fun aNewStateKeepsTheAddressThatThePersonTypes() {
        openTray(config("off"))
        rule.onNode(hasSetTextAction() and hasText("https://relay.example")).performTextReplacement("https://new.example")
        tap()
        waitForAnswer()
        assertShown(on = true)
        assertEquals(1, count(hasSetTextAction() and hasText("https://new.example")))
    }

    @Test fun everyCodeHasItsSentence() {
        val sentences = mapOf(
            "NO_TOKEN" to "Add the relay token first.",
            "INSECURE_URL" to "Use a secure (https) address for this relay.",
            "RELAY_UNREACHABLE" to "The relay did not answer. Try again.",
            "RELAY_TOO_OLD" to "Update the relay first.",
            "WRONG_RELAY" to "This is not the relay you set up. Check the address.",
            "OTHER_ACCOUNT" to "This relay already keeps another account.",
            "LOCKED" to "Unlock PearTube first.",
            "SOMETHING_NEW" to GENERAL,
            null to GENERAL,
        )
        sentences.forEach { (code, text) -> assertEquals("$code", text, accountCopyErrorText(code)) }
    }

    @Test fun savingTheRelayDoesNotSendTheState() {
        val relay = ExternalStreamingConfig.from(config("on")).homeRelay
        assertEquals(AccountCopyState.ON, relay.accountCopy)
        assertFalse(relay.toPatchJson().has("accountCopy"))
    }
}
