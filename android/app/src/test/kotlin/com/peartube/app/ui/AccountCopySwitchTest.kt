package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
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
import androidx.lifecycle.Lifecycle
import com.peartube.app.AppModel
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.Status
import com.peartube.app.call
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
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
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn

private const val LABEL = "Keep my account in sync through this relay"
private const val HELP = "Your devices can sync while the others are off. The relay cannot read your account."
private const val TURNING_OFF = "The relay may still have a copy of your account."
private const val GENERAL = "That did not work. Try again."
private const val OTHER_ACCOUNT = "This relay already keeps another account."
private const val SECOND = "https://second.example"

private enum class CopyState { OFF, ON, REMOVING }

// By name, so that this file compiles without the switch and each test then fails on what the tray shows.
private fun ExternalStreamingConfig.copyState(): CopyState? =
    homeRelay.call("getAccountCopy")?.let { CopyState.valueOf((it as Enum<*>).name) }

private fun AppModel.copyBusy() = (call("getAccountCopyBusy") as StateFlow<*>).value == true

private fun AppModel.copyError() = (call("getAccountCopyError") as StateFlow<*>).value

private fun AppModel.setCopy(enabled: Boolean) {
    call("setAccountCopy", enabled)
}

private suspend fun AppModel.refreshCopy() {
    suspendCoroutineUninterceptedOrReturn<Any?> { call("refreshAccountCopy", it) }
}

/** An engine that can only start, and only when a test names the channel that it opens. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowStartingEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        val opened = channel
        if (method != "start" || opened == null) throw WorkerException("not in this test: $method")
        return JSONObject().put("channel", opened)
    }

    companion object {
        @Volatile var channel: String? = null
    }
}

/** The account copy switch in the Home Relay tray, against a local stand-in for the engine. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h1600dp-xhdpi",
    shadows = [ShadowStartingEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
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
    /** What the config reports once the engine has handled a tap. Null leaves it as it is. */
    @Volatile private var configAfterCopy: JSONObject? = null
    @Volatile private var readGate = CountDownLatch(0)
    private val copyRequests = CopyOnWriteArrayList<String>()
    /** The config in the answer to a save, which the engine holds until [saveGate] opens. */
    @Volatile private var saveReply = config("off")
    @Volatile private var saveGate = CountDownLatch(0)
    @Volatile private var saves = 0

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
                val snapshot = configReply
                val gate = readGate
                configReads++
                gate.await(10, TimeUnit.SECONDS)
                snapshot?.let { "200 OK" to it }
                    ?: ("500 Internal Server Error" to JSONObject().put("error", "server text").put("code", "LOCKED"))
            }
            "PUT /v1/external/config" -> {
                saves++
                saveGate.await(10, TimeUnit.SECONDS)
                "200 OK" to saveReply
            }
            "POST /v1/external/account-copy" -> {
                copyRequests += sent
                copyGate.await(5, TimeUnit.SECONDS)
                configAfterCopy?.let { configReply = it }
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
        readGate.countDown()
        saveGate.countDown()
        ShadowStartingEngineBridge.channel = null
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

    /** Draws the settings with an engine, before the first config read. */
    private fun openSettings(content: @Composable () -> Unit = { ExternalStreamingSettingsSection(model) }) {
        val apiUrl = "http://127.0.0.1:${engine.localPort}"
        // Skip the start-up loads that a new apiUrl runs.
        model.javaClass.getDeclaredField("lastLoadedApiUrl").apply { isAccessible = true }.set(model, apiUrl)
        model.status.value = Status.from(JSONObject().put("apiUrl", apiUrl).put("channel", "a"))
        activity.setContent {
            Column(Modifier.verticalScroll(rememberScrollState())) { content() }
        }
        waitForLoad() // the one that a new owner starts
        configReads = 0
    }

    private fun waitForLoad() {
        rule.waitForIdle()
        rule.waitUntil(5_000) { rule.waitForIdle(); !model.externalConfigBusy.value }
        rule.waitForIdle()
    }

    /** The app opens another account. The address of the engine stays the same. */
    private fun changeAccount() {
        rule.runOnIdle { model.status.value = model.status.value!!.copy(channel = "b") }
        rule.waitForIdle()
    }

    /** Another start of the engine, with the same account. */
    private fun restartEngine(): Result<Status> {
        var result: Result<Status>? = null
        val start = (model.field("scope") as CoroutineScope).launch {
            result = runCatching { model.worker.start(model.settings.value) }
        }
        rule.waitUntil(5_000) { rule.waitForIdle(); start.isCompleted }
        rule.waitForIdle()
        return result!!
    }

    /** A start of the engine that opens [channel]. The status of the app does not name it yet. */
    private fun startOpens(channel: String) {
        ShadowStartingEngineBridge.channel = channel
        assertEquals("the start", channel, restartEngine().getOrThrow().channel)
        waitForLoad()
    }

    private fun showAccountKey(key: String) {
        rule.runOnIdle { model.accountSyncStatus.value = model.accountSyncStatus.value.copy(accountKey = key) }
        waitForLoad()
    }

    /**
     * Account b opens in the order of the app: start, status, account key. [type] replaces the text that the field
     * shows. The text of account a goes, and no later step drops the text of account b.
     */
    private fun onlyTheStartDropsText(type: (shown: String, text: String) -> Unit) {
        startOpens("a")
        showAccountKey("a".repeat(64))
        type("https://relay.example", "https://a.example")
        assertEquals("the text of a", 1, count(field("https://a.example")))
        configReply = config("off", SECOND)
        startOpens("b")
        assertEquals("the text of a after the start of b", 0, count(field("https://a.example")))
        type(SECOND, "https://b1.example")
        changeAccount()
        waitForLoad()
        assertEquals("the text of b after its status", 1, count(field("https://b1.example")))
        type("https://b1.example", "https://b2.example")
        showAccountKey("b".repeat(64))
        assertEquals("the text of b after its key", 1, count(field("https://b2.example")))
    }

    /** Taps the row if it is still there, then once more as a tap that the screen took before it changed. */
    private fun tapOldRow() {
        if (count(hasText(LABEL)) > 0) tap()
        rule.runOnIdle { model.setCopy(true) }
        rule.waitForIdle()
    }

    private fun assertNothingSent() {
        // The engine counts a request on its own thread: give a wrong one time to arrive.
        Thread.sleep(500)
        rule.waitForIdle()
        assertEquals("taps sent", 0, copyRequests.size)
        assertEquals("saves sent", 0, saves)
    }

    /** Loads the whole config that the engine reports now. */
    private fun load(config: JSONObject) {
        configReply = config
        rule.runOnIdle { model.loadExternalConfig() }
        rule.waitUntil(5_000) { rule.waitForIdle(); !model.externalConfigBusy.value }
        rule.waitForIdle()
    }

    private fun openTray(config: JSONObject) {
        openSettings()
        load(config)
        configReads = 0 // from here on, the reads of the open tray
        rule.onNodeWithText("Home Relay Handoff").performScrollTo().performClick()
        rule.waitForIdle()
        assertEquals("the tray is open", 1, count(hasText("REMOTE DOWNLOADS")))
        val relay = config.getJSONObject("homeRelay")
        val shown = when (relay.optString("accountCopy")) {
            "" -> false
            "removing" -> true
            else -> relay.getString("url").isNotBlank()
        }
        assertEquals("the switch", if (shown) 1 else 0, count(hasText(LABEL)))
    }

    private fun count(target: SemanticsMatcher) = rule.onAllNodes(target).fetchSemanticsNodes().size

    private fun tap() {
        rule.onNodeWithText(LABEL).performScrollTo().performClick()
    }

    private fun waitForAnswer() {
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            copyRequests.isNotEmpty() && !model.copyBusy()
        }
        rule.waitForIdle()
    }

    private fun state() = model.externalConfig.value?.copyState()

    private fun url() = model.externalConfig.value?.homeRelay?.url

    private fun refuse(code: String?) {
        copyStatus = "409 Conflict"
        copyReply = JSONObject().put("error", "server text").put("code", code)
    }

    /** The relay refused a tap, and the tray shows it. */
    private fun openTrayWithError() {
        openTray(config("off"))
        refuse("OTHER_ACCOUNT")
        tap()
        waitForAnswer()
        assertEquals(1, count(hasText(OTHER_ACCOUNT)))
    }

    /** Lets the timer read twice, so that the answer of the first read is on screen. */
    private fun waitForTimer() {
        val before = configReads
        rule.waitUntil(5_000) {
            rule.mainClock.advanceTimeBy(5_100)
            rule.waitForIdle()
            configReads >= before + 2
        }
        rule.waitForIdle()
    }

    /** Taps, and holds the read that follows. It has [first]; the timer then shows [second]. */
    private fun timerOvertakesTheReadAfterATap(first: JSONObject, second: JSONObject): CountDownLatch {
        openTray(config("off"))
        rule.waitUntil(5_000) { configReads >= 1 }
        rule.waitForIdle()
        configReply = first
        val before = configReads
        val slow = CountDownLatch(1)
        readGate = slow
        tap()
        rule.waitUntil(5_000) { rule.waitForIdle(); copyRequests.size == 1 && configReads > before }
        readGate = CountDownLatch(0)
        configReply = second
        waitForState(CopyState.ON)
        return slow
    }

    private fun field(text: String) = hasSetTextAction() and hasText(text)

    /** Starts [read] and holds the answer, which has the config of this moment. Later reads are not held. */
    private fun holdRead(read: suspend () -> Unit): Pair<CountDownLatch, Job> {
        rule.waitUntil(5_000) { configReads >= 1 }
        val gate = CountDownLatch(1)
        val before = configReads
        readGate = gate
        val job = (model.field("scope") as CoroutineScope).launch { read() }
        rule.waitUntil(5_000) { configReads > before }
        readGate = CountDownLatch(0)
        return gate to job
    }

    private fun Pair<CountDownLatch, Job>.release() {
        first.countDown()
        rule.waitUntil(5_000) { rule.waitForIdle(); second.isCompleted }
        rule.waitForIdle()
    }

    /** A tap is in flight while the app opens another account whose relay has the same address. */
    private fun tapThenChangeAccount() {
        openTray(config("off"))
        copyGate = CountDownLatch(1)
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        changeAccount()
        copyGate.countDown()
        waitForAnswer()
        waitForLoad()
    }

    /** Lets the polls run until the app shows [expected]. */
    private fun waitForState(expected: CopyState) {
        rule.waitUntil(5_000) {
            rule.mainClock.advanceTimeBy(5_100)
            rule.waitForIdle()
            state() == expected
        }
        rule.waitForIdle()
    }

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

    @Test fun anAddressOfSpacesIsNoSavedRelay() {
        openTray(config("off", url = "   "))
        assertEquals(0, count(hasText(LABEL)))
    }

    @Test fun anAddressOfSpacesKeepsARemovalVisibleButDisabled() {
        openTray(config("removing", url = "   "))
        assertEquals(1, count(hasText(TURNING_OFF)))
        assertEquals(0, count(hasText(HELP)))
        rule.onNodeWithText(LABEL).assertIsNotEnabled()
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
        waitForState(CopyState.OFF)
        assertEquals(1, count(hasText(HELP)))
        assertShown(on = false)
    }

    @Test fun aDeletedRelayKeepsTheRowUntilTheRemovalEnds() {
        openTray(config("removing", url = ""))
        assertEquals(1, count(hasText(TURNING_OFF)))
        assertShown(on = false)
        rule.onNodeWithText(LABEL).assertIsNotEnabled()

        configReply = config("off", url = "")
        waitForState(CopyState.OFF)
        assertEquals(0, count(hasText(LABEL)))
    }

    @Test fun aTapDuringARemovalTurnsOnTheNewRelay() {
        openTray(config("removing"))
        rule.onNodeWithText(LABEL).assertIsEnabled()
        configAfterCopy = config("on")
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
        assertEquals(null, model.copyError())
        assertEquals(null, model.externalConfigError.value)
        assertEquals(1, count(hasText(TURNING_OFF)))

        configReply = config("off")
        waitForState(CopyState.OFF)
        assertEquals(1, count(hasText(HELP)))
        assertEquals(null, model.copyError())
    }

    @Test fun twoTapsSendOneRequestAndTheSwitchWaitsForTheAnswer() {
        openTray(config("off"))
        copyGate = CountDownLatch(1)
        configAfterCopy = config("on")
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        rule.waitForIdle()
        rule.onNodeWithText(LABEL).assertIsNotEnabled()
        assertShown(on = false)
        tap()
        model.setCopy(true) // a second tap that lands before the switch is drawn as disabled
        copyGate.countDown()
        waitForAnswer()
        assertEquals(1, copyRequests.size)
        assertEquals(true, JSONObject(copyRequests.single()).get("enabled"))
        rule.onNodeWithText(LABEL).assertIsEnabled()
        assertShown(on = true)
    }

    @Test fun turningOffShowsRemovingWhenTheEngineReportsRemoving() {
        openTray(config("on"))
        configAfterCopy = config("removing")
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

    @Test fun theReplyOfATapNeverSetsTheState() {
        openTray(config("off"))
        tap() // the reply says on, the config still says off
        waitForAnswer()
        assertEquals(null, model.copyError())
        assertShown(on = false)
    }

    @Test fun theSwitchStaysBusyUntilTheReadAfterTheTapEnds() {
        openTray(config("off"))
        rule.waitUntil(5_000) { configReads >= 1 }
        copyGate = CountDownLatch(1)
        configAfterCopy = config("on")
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        readGate = CountDownLatch(1)
        val before = configReads
        copyGate.countDown()
        rule.waitUntil(4_000) { configReads > before }
        rule.waitForIdle()
        rule.onNodeWithText(LABEL).assertIsNotEnabled()
        assertShown(on = false)
        readGate.countDown()
        waitForAnswer()
        rule.onNodeWithText(LABEL).assertIsEnabled()
        assertShown(on = true)
    }

    @Test fun aFailedReadAfterATapKeepsTheStateUntilAPollRepairsIt() {
        openTray(config("on"))
        rule.waitUntil(5_000) { configReads >= 1 }
        copyGate = CountDownLatch(1)
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        configReply = null
        copyGate.countDown()
        waitForAnswer()
        assertEquals(null, model.copyError())
        assertShown(on = true)

        configReply = config("removing")
        waitForState(CopyState.REMOVING)
        assertEquals(1, count(hasText(TURNING_OFF)))
    }

    @Test fun aNewAddressDuringATapDropsTheErrorAboutTheOldOne() {
        openTray(config("off"))
        copyGate = CountDownLatch(1)
        copyStatus = "409 Conflict"
        copyReply = JSONObject().put("error", "server text").put("code", "WRONG_RELAY")
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        load(config("off", "https://new.example"))
        copyGate.countDown()
        waitForAnswer()
        assertEquals(null, model.copyError())
    }

    @Test fun aNewStateKeepsTheAddressThatThePersonTypes() {
        openTray(config("off"))
        rule.onNode(hasSetTextAction() and hasText("https://relay.example")).performTextReplacement("https://new.example")
        configReply = config("on")
        waitForState(CopyState.ON)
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
            "LOCKED" to "Unlock PearTube, or link this device again if it was removed.",
            "SOMETHING_NEW" to GENERAL,
            null to GENERAL,
        )
        openTray(config("off"))
        sentences.entries.forEachIndexed { index, (code, text) ->
            refuse(code)
            tap()
            rule.waitUntil(5_000) { copyRequests.size == index + 1 }
            waitForAnswer()
            assertEquals("$code", text, model.copyError())
            assertEquals("$code on screen", 1, count(hasText(text)))
        }
    }

    @Test fun savingTheRelayDoesNotSendTheState() {
        val saved = ExternalStreamingConfig.from(config("on"))
        assertEquals(CopyState.ON, saved.copyState())
        assertFalse(saved.homeRelay.toPatchJson().has("accountCopy"))
    }

    @Test fun aSlowReadFromBeforeTheTapChangesNothing() {
        openTray(config("off"))
        rule.waitUntil(5_000) { configReads >= 1 }
        configReply = config("on")
        val slow = holdRead { model.refreshCopy() }
        configReply = config("off")
        copyStatus = "409 Conflict"
        copyReply = JSONObject().put("error", "server text").put("code", "WRONG_RELAY")
        tap()
        waitForAnswer()
        slow.release()
        assertEquals(CopyState.OFF, state())
    }

    /** Turns the copy on. A read that starts during the tap has [first] and arrives after the tap ended. */
    private fun readDuringATapArrivesLate(first: String) {
        openTray(config(first))
        copyGate = CountDownLatch(1)
        configAfterCopy = config("on")
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        val slow = holdRead { model.refreshCopy() }
        copyGate.countDown()
        waitForAnswer()
        assertShown(on = true)
        slow.release()
        assertShown(on = true)
    }

    @Test fun aLateRemovingFromDuringATapChangesNothing() = readDuringATapArrivesLate("removing")

    @Test fun aLateOffFromDuringATapChangesNothing() = readDuringATapArrivesLate("off")

    @Test fun aSlowReadFromBeforeAnEngineStartChangesNothing() {
        openTray(config("off"))
        rule.waitUntil(5_000) { configReads >= 1 }
        configReply = config("on")
        val slow = holdRead { model.refreshCopy() }
        configReply = config("off")
        restartEngine()
        slow.release()
        waitForLoad()
        assertEquals(CopyState.OFF, state())
    }

    @Test fun aSlowWholeConfigKeepsTheNewerState() {
        openTray(config("off"))
        copyGate = CountDownLatch(1)
        configAfterCopy = config("on")
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        val slow = holdRead { model.loadExternalConfig() }
        copyGate.countDown()
        waitForAnswer()
        slow.first.countDown()
        rule.waitUntil(5_000) { rule.waitForIdle(); !model.externalConfigBusy.value }
        assertEquals(CopyState.ON, state())
    }

    @Test fun aLateOnOfAnotherAccountDoesNotShow() {
        tapThenChangeAccount()
        assertEquals(CopyState.OFF, state())
    }

    @Test fun aLateErrorOfAnotherAccountDoesNotShow() {
        copyStatus = "409 Conflict"
        copyReply = JSONObject().put("error", "server text").put("code", "OTHER_ACCOUNT")
        tapThenChangeAccount()
        assertEquals(null, model.copyError())
        assertEquals(CopyState.OFF, state())
    }

    @Test fun aRefusedOffShowsTheRemovalAtOnceWithTheError() {
        openTray(config("on"))
        configAfterCopy = config("removing")
        copyStatus = "409 Conflict"
        copyReply = JSONObject().put("error", "server text").put("code", "WRONG_RELAY")
        copyGate = CountDownLatch(1)
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        copyGate.countDown()
        waitForAnswer()
        assertEquals(1, copyRequests.size)
        assertEquals(1, count(hasText(TURNING_OFF)))
        assertEquals(1, count(hasText("This is not the relay you set up. Check the address.")))
        assertShown(on = false)
    }

    @Test fun theReadsStopInTheBackgroundAndStartAtOnceOnReturn() {
        openTray(config("off"))
        refuse("OTHER_ACCOUNT")
        tap()
        waitForAnswer()
        controller.pause().stop()
        assertEquals(Lifecycle.State.CREATED, activity.lifecycle.currentState)
        val before = configReads
        rule.mainClock.advanceTimeBy(20_000)
        // The engine counts a read on its own thread: give a wrong one time to arrive.
        Thread.sleep(500)
        assertEquals("reads in the background", before, configReads)

        val returned = rule.mainClock.currentTime
        controller.start()
        assertEquals(Lifecycle.State.STARTED, activity.lifecycle.currentState)
        rule.waitUntil(5_000) { configReads > before }
        assertTrue("the read does not wait for the next poll", rule.mainClock.currentTime - returned < 5_000)
        assertEquals("reads on return", before + 1, configReads)
        assertEquals(OTHER_ACCOUNT, model.copyError())
        controller.resume()
    }

    @Test fun reviewNewRelayIgnoresLateOldRelayReply() {
        openTray(config("off"))
        copyGate = CountDownLatch(1)
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        load(config("off", "https://new.example"))
        copyGate.countDown()
        waitForAnswer()
        assertEquals("https://new.example", model.externalConfig.value!!.homeRelay.url)
        assertEquals(CopyState.OFF, state())
    }

    @Test fun reviewFailureAfterOffReadsRealState() {
        openTray(config("on"))
        copyGate = CountDownLatch(1)
        tap()
        rule.waitUntil(5_000) { copyRequests.size == 1 }
        configReply = config("removing")
        copyStatus = "409 Conflict"
        copyReply = JSONObject().put("error", "server text").put("code", "WRONG_RELAY")
        copyGate.countDown()
        waitForAnswer()
        rule.mainClock.advanceTimeBy(15_100)
        rule.waitForIdle()
        assertEquals(1, count(hasText("This is not the relay you set up. Check the address.")))
        assertEquals(CopyState.REMOVING, state())
    }

    @Test fun reviewDroppedReadHasAnotherChance() {
        openTray(config("off"))
        rule.waitUntil(5_000) { configReads >= 1 }
        configReply = config("on")
        val slow = holdRead { model.refreshCopy() }
        val changed = config("off")
        changed.getJSONObject("homeRelay").put("hasApiToken", false)
        load(changed)
        slow.release()
        assertEquals(CopyState.OFF, state())
        configReply = config("on")
        waitForState(CopyState.ON)
    }

    @Test fun reviewTwoReadsFinishInReverseOrder() {
        val slow = timerOvertakesTheReadAfterATap(first = config("off"), second = config("on"))
        slow.countDown()
        waitForAnswer()
        assertEquals("the later read wins", CopyState.ON, state())
        assertShown(on = true)
    }

    @Test fun anOldReplyWithoutAStateKeepsTheRowAndTheTimer() {
        val slow = timerOvertakesTheReadAfterATap(first = config(null), second = config("on"))
        slow.countDown()
        waitForAnswer()
        assertEquals("the row stays", 1, count(hasText(LABEL)))
        assertShown(on = true)
        configReply = config("removing")
        waitForState(CopyState.REMOVING)
    }

    @Test fun reviewTwoWholeLoadsOutOfOrder() {
        openTray(config("off"))
        val scope = model.field("scope") as CoroutineScope
        val active = scope.coroutineContext[Job]!!.children.toSet()
        val slow = holdRead { model.loadExternalConfig() }
        val pending = scope.coroutineContext[Job]!!.children.filterNot { it in active }.toList()
        assertTrue(pending.isNotEmpty())
        configReply = config("on", SECOND)
        rule.runOnIdle { model.loadExternalConfig() }
        rule.waitUntil(5_000) { rule.waitForIdle(); url() == SECOND }
        slow.first.countDown()
        rule.waitUntil(5_000) { rule.waitForIdle(); pending.all { it.isCompleted } }
        assertEquals("saved address", SECOND, url())
        assertEquals(CopyState.ON, state())
    }

    @Test fun aNewSavedAddressMovesTheFieldTheSwitchAndDropsTheError() {
        openTrayWithError()
        configReply = config("on", SECOND)
        waitForState(CopyState.ON)
        assertEquals("the field follows", 1, count(field(SECOND)))
        assertShown(on = true)
        rule.onNodeWithText(LABEL).assertIsEnabled()
        assertEquals("the error of the old relay", 0, count(hasText(OTHER_ACCOUNT)))
    }

    @Test fun anEditedAddressStaysAndDisablesTheSwitchUntilItIsTheSavedOne() {
        openTray(config("off"))
        rule.onNode(field("https://relay.example")).performTextReplacement("https://draft.example")
        rule.waitForIdle()
        rule.onNodeWithText(LABEL).assertIsNotEnabled()
        configReply = config("on", SECOND)
        waitForState(CopyState.ON)
        assertEquals("the typed text stays", 1, count(field("https://draft.example")))
        rule.onNodeWithText(LABEL).assertIsNotEnabled()

        rule.onNode(field("https://draft.example")).performTextReplacement("$SECOND ")
        rule.waitForIdle()
        rule.onNodeWithText(LABEL).assertIsEnabled()
        configReply = config("off")
        waitForState(CopyState.OFF)
        assertEquals("the field follows again", 1, count(field("https://relay.example")))
    }

    @Test fun reviewChangedAddressInTapRead() {
        openTray(config("off"))
        refuse("OTHER_ACCOUNT")
        configAfterCopy = config("on", SECOND)
        tap()
        waitForAnswer()
        assertEquals("error of the old relay", null, model.copyError())
        assertEquals(SECOND, url())
    }

    @Test fun reviewRelayChangedInConfigAfterError() {
        openTrayWithError()
        load(config("on", SECOND))
        assertEquals(SECOND, url())
        assertEquals("old error on new address", 0, count(hasText(OTHER_ACCOUNT)))
    }

    @Test fun anotherAccountAtTheSameAddressDropsTheError() {
        openTrayWithError()
        changeAccount()
        waitForTimer()
        assertEquals("the error of the other account", 0, count(hasText(OTHER_ACCOUNT)))
    }

    @Test fun anotherEngineAtTheSameAddressDropsTheError() {
        openTrayWithError()
        restartEngine()
        waitForTimer()
        assertEquals("the error of the other engine", 0, count(hasText(OTHER_ACCOUNT)))
    }

    @Test fun anAddressThatDisappearsDuringARemovalDisablesTheRow() {
        openTray(config("removing"))
        rule.onNodeWithText(LABEL).assertIsEnabled()
        configReply = config("removing", url = "")
        waitForTimer()
        assertEquals(1, count(hasText(TURNING_OFF)))
        rule.onNodeWithText(LABEL).assertIsNotEnabled()
    }

    @Test fun aSaveThatATapOvertookDoesNotMixTwoConfigs() {
        openTray(config("off"))
        saveReply = config("off", "https://old.example")
        saveGate = CountDownLatch(1)
        rule.runOnIdle { model.updateExternalConfig(JSONObject()) }
        rule.waitUntil(5_000) { rule.waitForIdle(); saves == 1 }
        configAfterCopy = config("on", SECOND)
        rule.runOnIdle { model.setCopy(true) }
        waitForAnswer()
        saveGate.countDown()
        rule.waitUntil(5_000) { rule.waitForIdle(); !model.externalConfigBusy.value }
        assertEquals(SECOND, url())
        assertEquals(CopyState.ON, state())
    }

    @Test fun aLoadThatAnEngineStartOvertookReadsAgain() {
        openSettings()
        configReply = config("off", "https://old.example")
        readGate = CountDownLatch(1)
        val slow = readGate
        rule.runOnIdle { model.loadExternalConfig() }
        rule.waitUntil(5_000) { rule.waitForIdle(); configReads == 1 }
        readGate = CountDownLatch(0)
        configReply = config("on", SECOND)
        restartEngine()
        slow.countDown()
        rule.waitUntil(5_000) { rule.waitForIdle(); !model.externalConfigBusy.value && url() != null }
        assertEquals(SECOND, url())
        assertEquals(CopyState.ON, state())
        assertEquals("one new read", 2, configReads)
    }

    @Test fun aTapBeforeTheFirstReadOfAnotherAccountSendsNothing() {
        openTray(config("off"))
        configReply = config("on", SECOND)
        val slow = CountDownLatch(1)
        readGate = slow
        changeAccount()
        tapOldRow()
        assertNothingSent()
        assertEquals("the row of the old account", 0, count(hasText(LABEL)))
        assertEquals("the address of the old account", 0, count(field("https://relay.example")))
        slow.countDown()
        waitForLoad()
        assertEquals(SECOND, url())
        assertShown(on = true)
    }

    @Test fun aTapAfterAFailedReadOfAnotherAccountSendsNothing() {
        openTray(config("off"))
        configReply = null
        changeAccount()
        waitForLoad()
        tapOldRow()
        assertNothingSent()
        assertEquals("the row of the old account", 0, count(hasText(LABEL)))
        waitForLoad()
        configReply = config("on", SECOND)
        waitForState(CopyState.ON)
        assertEquals(SECOND, url())
        assertShown(on = true)
        assertEquals("the error of the failed load", null, model.externalConfigError.value)
    }

    @Test fun aTapAfterTheReadOfAnotherAccountSendsOneRequest() {
        openTray(config("off"))
        configReply = config("off", SECOND)
        changeAccount()
        rule.waitUntil(5_000) {
            rule.mainClock.advanceTimeBy(5_100)
            rule.waitForIdle()
            url() == SECOND
        }
        waitForLoad()
        configAfterCopy = config("on", SECOND)
        tap()
        waitForAnswer()
        assertEquals(1, copyRequests.size)
        assertShown(on = true)
    }

    @Test fun anotherAccountShowsItsRowWhenTheOldOneWasHidden() {
        for ((old, channel) in listOf(config("off", url = "") to "b", config(null) to "c")) {
            if (channel == "b") openTray(old) else load(old)
            assertEquals("hidden", 0, count(hasText(LABEL)))
            configReply = config("on", SECOND)
            rule.runOnIdle { model.status.value = model.status.value!!.copy(channel = channel) }
            waitForLoad()
            assertEquals("the address of $channel", SECOND, url())
            assertShown(on = true)
        }
    }

    @Test fun aSaveBeforeTheFirstReadOfAnotherAccountSendsNothing() {
        openTray(config("off"))
        rule.onNode(field("https://relay.example")).performTextReplacement("https://draft.example")
        configReply = config("on", SECOND)
        val slow = CountDownLatch(1)
        readGate = slow
        changeAccount()
        rule.runOnIdle { model.updateExternalConfig(JSONObject()) }
        assertNothingSent()
        slow.countDown()
        waitForLoad()
        assertEquals("the unsaved text of the old account", 0, count(field("https://draft.example")))
        assertEquals("the saved address", 1, count(field(SECOND)))
    }

    @Test fun aTapAndASaveInTheSameMomentAsAnAccountChangeSendNothing() {
        openTray(config("off"))
        configReply = config("on", SECOND)
        rule.runOnIdle {
            model.status.value = model.status.value!!.copy(channel = "b")
            model.setCopy(true)
            model.updateExternalConfig(JSONObject())
        }
        assertNothingSent()
        waitForLoad()
        assertEquals(SECOND, url())
    }

    @Test fun anEngineRestartWithTheSameAccountKeepsTheUnsavedText() {
        openTray(config("off"))
        rule.onNode(field("https://relay.example")).performTextReplacement("https://draft.example")
        rule.waitForIdle()
        val slow = CountDownLatch(1)
        readGate = slow
        restartEngine()
        assertEquals("the row waits for the engine", 0, count(hasText(LABEL)))
        assertEquals("the unsaved text", 1, count(field("https://draft.example")))
        slow.countDown()
        waitForLoad()
        assertEquals("the row returns", 1, count(hasText(LABEL)))
        assertEquals("the unsaved text after the read", 1, count(field("https://draft.example")))
    }

    @Test fun onlyTheStartOfAnotherAccountDropsTheRelayText() {
        openTray(config("off"))
        onlyTheStartDropsText { shown, text ->
            rule.onNode(field(shown)).performTextReplacement(text)
            rule.waitForIdle()
        }
    }

    @Test fun onlyTheStartOfAnotherAccountDropsTheSourceText() {
        openSettings { SourceSettings(model, onAdded = {}, providers = {}) }
        onlyTheStartDropsText { _, text ->
            if (count(hasSetTextAction()) == 0) rule.onNodeWithText("Add a source").performClick()
            rule.onNode(hasSetTextAction()).performTextReplacement(text)
            rule.waitForIdle()
        }
    }

    @Test fun reviewNewDraftBetweenStatusAndKey() {
        openTray(config("off"))
        showAccountKey("a".repeat(64))
        configReply = config("off", SECOND)
        changeAccount()
        waitForLoad()
        rule.onNode(field(SECOND)).performTextReplacement("https://newdraft.example")
        rule.waitForIdle()
        assertEquals(1, count(field("https://newdraft.example")))
        showAccountKey("b".repeat(64))
        assertEquals("B's draft after B's key arrives", 1, count(field("https://newdraft.example")))
    }

    @Test fun reviewOlderEngineAfterRestart() {
        openTray(config("on"))
        rule.waitUntil(5_000) { configReads >= 1 }
        configReply = config(null)
        val read = (model.field("scope") as CoroutineScope).launch { model.refreshCopy() }
        rule.waitUntil(5_000) { rule.waitForIdle(); read.isCompleted }
        assertEquals(0, count(hasText(LABEL)))
    }

    @Test fun reviewOtherDeviceTurnsOn() {
        openTray(config("off"))
        rule.waitUntil(5_000) { configReads >= 1 }
        configReply = config("on")
        waitForState(CopyState.ON)
    }
}
