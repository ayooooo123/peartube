package com.peartube.app

import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.mapLoopbackRouteToHrpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket

class PhoneLinkTvTest {
    private val validToken = "A".repeat(64) // 64 base64url chars -> 48 decoded bytes
    private val validPk = "0123456789abcdef".repeat(4)

    @Test
    fun candidateQrValidatorAcceptsValidPkPinnedQrAndRejectsShortCodesAndMissingPk() {
        val validUri = "peartube://pair/$validToken?m=c&pk=$validPk&lan=192.168.1.42%3A49737"
        val parsed = parseCandidatePairUri(validUri).getOrThrow()
        assertEquals(validToken, parsed.token)
        assertEquals(validPk, parsed.peerKey)
        assertEquals("192.168.1.42", parsed.lanHost)
        assertEquals(49737, parsed.lanPort)

        assertTrue(parseCandidatePairUri("peartube://pair/$validToken?m=c").isFailure)
        assertTrue(parseCandidatePairUri("peartube://pair/$validToken?m=c&pk=1234abcd").isFailure)
        assertTrue(parseCandidatePairUri("peartube://pair/$validToken?m=c&pk=${"z".repeat(64)}").isFailure)
        assertTrue(parseCandidatePairUri("peartube://pair/$validToken?pk=$validPk").isFailure)
        assertTrue(parseCandidatePairUri("ABCD-1234").isFailure)
        assertTrue(parseCandidatePairUri("PT-ABCD-EFGH-IJKL-MNOP").isFailure)
        assertTrue(parseCandidatePairUri("peartube://pair/AAAA?m=c&pk=$validPk").isFailure)
    }

    @Test
    fun linkTvStateFlowHandlesHappyPathVaultLockedAndFriendlyErrors() {
        assertEquals(PhoneLinkTvStep.VaultLocked, PhoneLinkTvLogic.initialStep(vaultLocked = true))
        assertEquals(PhoneLinkTvStep.Scan, PhoneLinkTvLogic.initialStep(vaultLocked = false))

        val (badStep, badParsed) = PhoneLinkTvLogic.onQrScanned("PT-1234-5678", vaultLocked = false)
        assertEquals(null, badParsed)
        assertEquals(PhoneLinkTvLogic.ERROR_INVALID_QR, (badStep as PhoneLinkTvStep.Error).message)

        val validUri = "peartube://pair/$validToken?m=c&pk=$validPk"
        val (connStep, parsed) = PhoneLinkTvLogic.onQrScanned(validUri, vaultLocked = false)
        assertEquals(PhoneLinkTvStep.Connecting, connStep)
        assertNotNull(parsed)

        val acceptResult = PairAcceptResult.from(
            JSONObject()
                .put("mode", "candidate")
                .put("requestId", "req-42")
                .put("sessionId", "a".repeat(32))
                .put("sasCode", "4817")
                .put("deviceName", "Living Room TV")
                .put("peerKey", validPk)
                .put("state", "sas"),
        )
        val sasStep = PhoneLinkTvLogic.onAcceptSucceeded(acceptResult) as PhoneLinkTvStep.ConfirmSas
        assertEquals("4817", sasStep.sasCode)
        assertEquals("Living Room TV", sasStep.tvName)
        assertEquals("4 8 1 7", formatSasSpaced(sasStep.sasCode))
        assertEquals("4, 8, 1, 7", formatSasAccessible(sasStep.sasCode))

        val linkingStep = PhoneLinkTvLogic.onApproveStarted(sasStep) as PhoneLinkTvStep.Linking
        assertEquals("Living Room TV", linkingStep.tvName)

        val successStep = PhoneLinkTvLogic.onApproveResult(
            linkingStep,
            PairCandidateApproveResult(approved = true, linked = true, deviceName = "Living Room TV"),
        ) as PhoneLinkTvStep.Success
        assertEquals("Living Room TV", successStep.tvName)

        assertEquals(PhoneLinkTvLogic.ERROR_EXPIRED, PhoneLinkTvLogic.friendlyErrorMessage("expired"))
        assertEquals(PhoneLinkTvLogic.ERROR_ALREADY_USED, PhoneLinkTvLogic.friendlyErrorMessage("offer_limit_exceeded"))
        assertEquals(PhoneLinkTvLogic.ERROR_ALREADY_USED, PhoneLinkTvLogic.friendlyErrorMessage("invalid_session"))
        assertEquals(
            PhoneLinkTvLogic.ERROR_UNREACHABLE,
            PhoneLinkTvLogic.friendlyErrorMessage("Could not reach the TV. Check the QR code."),
        )
        assertEquals(PhoneLinkTvStep.VaultLocked, PhoneLinkTvLogic.mapErrorToStep("vault_locked"))
    }

    @Test
    fun closeAndReopenDropsStaleTvSasAndCancelsStaleSessionWhileScopingRemoteEvents(): Unit = runBlocking {
        val tvAUri = "peartube://pair/$validToken?m=c&pk=$validPk"
        val tvBUri = "peartube://pair/${"B".repeat(64)}?m=c&pk=${"f".repeat(64)}"
        val tvAAcceptEntered = CompletableDeferred<Unit>()
        val tvAAcceptGate = CompletableDeferred<Unit>()
        val staleDenied = CompletableDeferred<Pair<String, String>>()

        val sheetOpen = MutableStateFlow(false)
        val stepFlow = MutableStateFlow<PhoneLinkTvStep>(PhoneLinkTvStep.Scan)
        val host = object : PhoneLinkTvHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "Phone"
            override suspend fun pairAccept(uri: String, phoneName: String): Result<PairAcceptResult> {
                return if (uri == tvAUri) {
                    tvAAcceptEntered.complete(Unit)
                    tvAAcceptGate.await()
                    Result.success(
                        PairAcceptResult(
                            requestId = "req-tv-a",
                            sessionId = "sess-a",
                            sasCode = "1111",
                            deviceName = "Old TV",
                            peerKey = validPk,
                            state = "sas",
                        ),
                    )
                } else {
                    Result.success(
                        PairAcceptResult(
                            requestId = "req-tv-b",
                            sessionId = "sess-b",
                            sasCode = "9999",
                            deviceName = "New TV",
                            peerKey = "f".repeat(64),
                            state = "sas",
                        ),
                    )
                }
            }
            override suspend fun pairApprove(requestId: String) =
                Result.success(PairCandidateApproveResult(approved = true, linked = true, deviceName = "New TV"))
            override suspend fun pairDeny(requestId: String, reason: String): Result<JSONObject> {
                if (requestId == "req-tv-a" && !staleDenied.isCompleted) {
                    staleDenied.complete(requestId to reason)
                }
                return Result.success(JSONObject().put("denied", true))
            }
            override suspend fun pairCancel(reason: String) = Result.success(PairStatus())
        }

        val controller = PhoneLinkTvController(this, sheetOpen, stepFlow, host)

        // 1. Open sheet, scan TV A -> suspend in pairAccept -> close and reopen sheet.
        controller.open()
        controller.onQrScanned(tvAUri)
        tvAAcceptEntered.await()
        assertEquals(PhoneLinkTvStep.Connecting, stepFlow.value)

        controller.close()
        controller.open()
        assertEquals(PhoneLinkTvStep.Scan, stepFlow.value)

        // 2. Late completion of TV A MUST NOT display TV A's SAS and MUST cancel req-tv-a!
        tvAAcceptGate.complete(Unit)
        val (deniedId, deniedReason) = withTimeout(2_000L) { staleDenied.await() }
        assertEquals("req-tv-a", deniedId)
        assertEquals("cancelled", deniedReason)
        assertEquals(PhoneLinkTvStep.Scan, stepFlow.value)

        // 3. Scan TV B -> reaches ConfirmSas(sess-b, 9999). Stale remote event for sess-a is ignored.
        controller.onQrScanned(tvBUri)
        val sasB = withTimeout(2_000L) {
            stepFlow.first { it is PhoneLinkTvStep.ConfirmSas } as PhoneLinkTvStep.ConfirmSas
        }
        assertEquals("sess-b", sasB.sessionId)
        assertEquals("9999", sasB.sasCode)

        controller.onRemotePairEvent(PairEvent(type = "failed", sessionId = "sess-a", reason = "expired"))
        assertEquals(sasB, stepFlow.value)

        // 4. Matching remote event for sess-b updates state cleanly.
        controller.onRemotePairEvent(PairEvent(type = "failed", sessionId = "sess-b", reason = "expired"))
        assertEquals(PhoneLinkTvStep.Error(PhoneLinkTvLogic.ERROR_EXPIRED), stepFlow.value)
    }

    @Test
    fun overlappingPhoneScansSerializeAgainstSingleSlotDialerWithoutUnscopedCancelClobberingScanB(): Unit = runBlocking {
        val tvAUri = "peartube://pair/$validToken?m=c&pk=$validPk"
        val tvBUri = "peartube://pair/${"B".repeat(64)}?m=c&pk=${"f".repeat(64)}"
        val tvAAcceptEntered = CompletableDeferred<Unit>()
        val tvAAcceptGate = CompletableDeferred<Unit>()
        val events = mutableListOf<String>()

        var inFlightAccepts = 0
        var maxConcurrentAccepts = 0
        var activeSlot: PairAcceptResult? = null
        var unscopedCancelCalls = 0

        val sheetOpen = MutableStateFlow(false)
        val stepFlow = MutableStateFlow<PhoneLinkTvStep>(PhoneLinkTvStep.Scan)
        val host = object : PhoneLinkTvHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "Phone"
            override suspend fun pairAccept(uri: String, phoneName: String): Result<PairAcceptResult> {
                inFlightAccepts++
                if (inFlightAccepts > maxConcurrentAccepts) maxConcurrentAccepts = inFlightAccepts
                try {
                    return if (uri == tvAUri) {
                        events += "accept-a-start"
                        tvAAcceptEntered.complete(Unit)
                        tvAAcceptGate.await()
                        val res = PairAcceptResult(
                            requestId = "req-tv-a",
                            sessionId = "sess-a",
                            sasCode = "1111",
                            deviceName = "Old TV",
                            peerKey = validPk,
                            state = "sas",
                        )
                        activeSlot = res
                        events += "accept-a-done"
                        Result.success(res)
                    } else {
                        events += "accept-b-start"
                        // Single-slot dialer must already have been cleaned up before scan B starts.
                        assertEquals(null, activeSlot)
                        val res = PairAcceptResult(
                            requestId = "req-tv-b",
                            sessionId = "sess-b",
                            sasCode = "9999",
                            deviceName = "New TV",
                            peerKey = "f".repeat(64),
                            state = "sas",
                        )
                        activeSlot = res
                        events += "accept-b-done"
                        Result.success(res)
                    }
                } finally {
                    inFlightAccepts--
                }
            }
            override suspend fun pairApprove(requestId: String): Result<PairCandidateApproveResult> {
                events += "approve-$requestId"
                assertEquals(requestId, activeSlot?.requestId)
                activeSlot = null
                return Result.success(PairCandidateApproveResult(approved = true, linked = true, deviceName = "New TV"))
            }
            override suspend fun pairDeny(requestId: String, reason: String): Result<JSONObject> {
                events += "deny-$requestId"
                if (activeSlot?.requestId == requestId) activeSlot = null
                return Result.success(JSONObject().put("denied", true))
            }
            override suspend fun pairCancel(reason: String): Result<PairStatus> {
                unscopedCancelCalls++
                events += "cancel-$reason"
                activeSlot = null
                return Result.success(PairStatus())
            }
        }

        val controller = PhoneLinkTvController(this, sheetOpen, stepFlow, host)

        // Start scan A -> suspend -> close -> reopen -> immediately scan B while A is still in flight.
        controller.open()
        controller.onQrScanned(tvAUri)
        tvAAcceptEntered.await()

        controller.close()
        controller.open()
        controller.onQrScanned(tvBUri)
        assertEquals(PhoneLinkTvStep.Connecting, stepFlow.value)

        // Release A: A must finish & deny its own req-tv-a BEFORE B enters pairAccept.
        tvAAcceptGate.complete(Unit)
        val sasB = withTimeout(2_000L) {
            stepFlow.first { it is PhoneLinkTvStep.ConfirmSas } as PhoneLinkTvStep.ConfirmSas
        }
        assertEquals("req-tv-b", sasB.requestId)
        assertEquals("sess-b", sasB.sessionId)
        assertEquals("9999", sasB.sasCode)
        assertEquals(1, maxConcurrentAccepts)
        assertEquals(0, unscopedCancelCalls)
        assertEquals("req-tv-b", activeSlot?.requestId)
        assertEquals(
            listOf("accept-a-start", "accept-a-done", "deny-req-tv-a", "accept-b-start", "accept-b-done"),
            events,
        )

        // Approving scan B succeeds cleanly with scan B's slot intact.
        controller.approve()
        val done = withTimeout(2_000L) {
            stepFlow.first { it is PhoneLinkTvStep.Success } as PhoneLinkTvStep.Success
        }
        assertEquals("New TV", done.tvName)
    }

    @Test
    fun closeDuringApprovalHoldsDialerMutexUntilApproveSettlesBeforeScanBStarts(): Unit = runBlocking {
        val tvAUri = "peartube://pair/$validToken?m=c&pk=$validPk"
        val tvBUri = "peartube://pair/${"B".repeat(64)}?m=c&pk=${"f".repeat(64)}"
        val approveAEntered = CompletableDeferred<Unit>()
        val approveAGate = CompletableDeferred<Unit>()
        val events = mutableListOf<String>()

        var inFlightDialerCalls = 0
        var maxConcurrentDialerCalls = 0
        var approveWasCancelled = false
        var acceptBStarted = false
        var linkedSuccessCallbacks = 0

        val sheetOpen = MutableStateFlow(false)
        val stepFlow = MutableStateFlow<PhoneLinkTvStep>(PhoneLinkTvStep.Scan)
        val host = object : PhoneLinkTvHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "Phone"
            override suspend fun pairAccept(uri: String, phoneName: String): Result<PairAcceptResult> {
                inFlightDialerCalls++
                if (inFlightDialerCalls > maxConcurrentDialerCalls) maxConcurrentDialerCalls = inFlightDialerCalls
                try {
                    return if (uri == tvAUri) {
                        events += "accept-a"
                        Result.success(
                            PairAcceptResult(
                                requestId = "req-tv-a",
                                sessionId = "sess-a",
                                sasCode = "1111",
                                deviceName = "Old TV",
                                peerKey = validPk,
                                state = "sas",
                            ),
                        )
                    } else {
                        acceptBStarted = true
                        events += "accept-b-start"
                        val res = PairAcceptResult(
                            requestId = "req-tv-b",
                            sessionId = "sess-b",
                            sasCode = "9999",
                            deviceName = "New TV",
                            peerKey = "f".repeat(64),
                            state = "sas",
                        )
                        events += "accept-b-done"
                        Result.success(res)
                    }
                } finally {
                    inFlightDialerCalls--
                }
            }
            override suspend fun pairApprove(requestId: String): Result<PairCandidateApproveResult> {
                inFlightDialerCalls++
                if (inFlightDialerCalls > maxConcurrentDialerCalls) maxConcurrentDialerCalls = inFlightDialerCalls
                events += "approve-$requestId-start"
                if (!approveAEntered.isCompleted) approveAEntered.complete(Unit)
                return try {
                    approveAGate.await()
                    events += "approve-$requestId-done"
                    Result.success(PairCandidateApproveResult(approved = true, linked = true, deviceName = "Old TV"))
                } catch (e: CancellationException) {
                    approveWasCancelled = true
                    throw e
                } finally {
                    inFlightDialerCalls--
                }
            }
            override suspend fun pairDeny(requestId: String, reason: String) =
                Result.success(JSONObject().put("denied", true))
            override suspend fun pairCancel(reason: String) = Result.success(PairStatus())
            override suspend fun onLinkedSuccess() {
                linkedSuccessCallbacks++
            }
        }

        val controller = PhoneLinkTvController(this, sheetOpen, stepFlow, host)

        // 1. Scan TV A -> ConfirmSas -> tap Link (approve suspends in deliver).
        controller.open()
        controller.onQrScanned(tvAUri)
        withTimeout(2_000L) {
            stepFlow.first { it is PhoneLinkTvStep.ConfirmSas }
        }
        controller.approve()
        approveAEntered.await()
        assertTrue(stepFlow.value is PhoneLinkTvStep.Linking)

        // 2. Dismiss sheet during approval, reopen, and scan TV B -> scan B MUST wait on dialerMutex!
        controller.close()
        assertEquals(PhoneLinkTvStep.Scan, stepFlow.value)
        controller.open()
        controller.onQrScanned(tvBUri)
        assertEquals(PhoneLinkTvStep.Connecting, stepFlow.value)
        delay(30L)
        assertEquals(false, acceptBStarted)
        assertEquals(false, approveWasCancelled)

        // 3. Release TV A's approval -> settles without mutating UI -> THEN TV B's pairAccept runs cleanly.
        approveAGate.complete(Unit)
        val sasB = withTimeout(2_000L) {
            stepFlow.first { it is PhoneLinkTvStep.ConfirmSas } as PhoneLinkTvStep.ConfirmSas
        }
        assertEquals("req-tv-b", sasB.requestId)
        assertEquals("sess-b", sasB.sessionId)
        assertEquals("9999", sasB.sasCode)
        assertEquals(1, maxConcurrentDialerCalls)
        assertEquals(false, approveWasCancelled)
        assertEquals(0, linkedSuccessCallbacks)
        assertEquals(
            listOf("accept-a", "approve-req-tv-a-start", "approve-req-tv-a-done", "accept-b-start", "accept-b-done"),
            events,
        )
    }

    @Test
    fun fullPhoneLinkTvControllerFlowCoversVaultUnlockScanSasDenyRescanAndSuccess(): Unit = runBlocking {
        val tvUri1 = "peartube://pair/$validToken?m=c&pk=$validPk"
        val tvUri2 = "peartube://pair/${"C".repeat(64)}?m=c&pk=${"e".repeat(64)}"
        var vaultLocked = true
        val deniedReasons = mutableListOf<Pair<String, String>>()
        val deniedSignal = CompletableDeferred<Unit>()
        var linkedSuccessCount = 0

        val sheetOpen = MutableStateFlow(false)
        val stepFlow = MutableStateFlow<PhoneLinkTvStep>(PhoneLinkTvStep.Scan)
        val host = object : PhoneLinkTvHost {
            override fun isVaultLocked() = vaultLocked
            override fun defaultDeviceName() = "Pixel Phone"
            override suspend fun pairAccept(uri: String, phoneName: String): Result<PairAcceptResult> {
                return if (uri == tvUri1) {
                    Result.success(
                        PairAcceptResult(
                            requestId = "req-1",
                            sessionId = "sess-1",
                            sasCode = "4817",
                            deviceName = "Living Room TV",
                            peerKey = validPk,
                            state = "sas",
                        ),
                    )
                } else {
                    Result.success(
                        PairAcceptResult(
                            requestId = "req-2",
                            sessionId = "sess-2",
                            sasCode = "7391",
                            deviceName = "Living Room TV",
                            peerKey = "e".repeat(64),
                            state = "sas",
                        ),
                    )
                }
            }

            override suspend fun pairApprove(requestId: String): Result<PairCandidateApproveResult> {
                assertEquals("req-2", requestId)
                return Result.success(
                    PairCandidateApproveResult(approved = true, linked = true, deviceName = "Living Room TV"),
                )
            }

            override suspend fun pairDeny(requestId: String, reason: String): Result<JSONObject> {
                deniedReasons += requestId to reason
                if (!deniedSignal.isCompleted) deniedSignal.complete(Unit)
                return Result.success(JSONObject().put("denied", true))
            }

            override suspend fun pairCancel(reason: String) = Result.success(PairStatus())
            override suspend fun onLinkedSuccess() {
                linkedSuccessCount++
            }
        }

        val controller = PhoneLinkTvController(this, sheetOpen, stepFlow, host)

        // 1. Vault locked -> open shows VaultLocked; unlocking + retryScan opens scanner.
        controller.open()
        assertEquals(true, sheetOpen.value)
        assertEquals(PhoneLinkTvStep.VaultLocked, stepFlow.value)
        vaultLocked = false
        controller.retryScan()
        assertEquals(PhoneLinkTvStep.Scan, stepFlow.value)

        // 2. Non-candidate short code rejected cleanly with canRescan=true -> retryScan recovers.
        controller.onQrScanned("PT-ABCD-1234")
        val badQrErr = stepFlow.value as PhoneLinkTvStep.Error
        assertEquals(PhoneLinkTvLogic.ERROR_INVALID_QR, badQrErr.message)
        assertEquals(true, badQrErr.canRescan)
        controller.retryScan()
        assertEquals(PhoneLinkTvStep.Scan, stepFlow.value)

        // 3. Valid candidate QR -> ConfirmSas -> user taps "Numbers don't match" -> denies with mismatch & closes.
        controller.onQrScanned(tvUri1)
        val sas1 = withTimeout(2_000L) {
            stepFlow.first { it is PhoneLinkTvStep.ConfirmSas } as PhoneLinkTvStep.ConfirmSas
        }
        assertEquals("4817", sas1.sasCode)
        assertEquals("Living Room TV", sas1.tvName)
        controller.deny(reason = "mismatch")
        withTimeout(2_000L) { deniedSignal.await() }
        assertEquals(listOf("req-1" to "mismatch"), deniedReasons)
        assertEquals(false, sheetOpen.value)
        assertEquals(PhoneLinkTvStep.Scan, stepFlow.value)

        // 4. Reopen -> scan second QR -> ConfirmSas -> approve -> Success + onLinkedSuccess called once.
        controller.open()
        controller.onQrScanned(tvUri2)
        val sas2 = withTimeout(2_000L) {
            stepFlow.first { it is PhoneLinkTvStep.ConfirmSas } as PhoneLinkTvStep.ConfirmSas
        }
        assertEquals("7391", sas2.sasCode)
        controller.approve()
        val success = withTimeout(2_000L) {
            stepFlow.first { it is PhoneLinkTvStep.Success } as PhoneLinkTvStep.Success
        }
        assertEquals("Living Room TV", success.tvName)
        assertEquals(1, linkedSuccessCount)
        controller.close()
        assertEquals(false, sheetOpen.value)
        assertEquals(PhoneLinkTvStep.Scan, stepFlow.value)
    }

    private val removedText = "This device was removed from the account. It cannot link other devices."

    /** Scans a TV code while the engine answers every call with this error, over the app's own RPC path. */
    private fun stepAfterEngineError(message: String, code: String): PhoneLinkTvStep = runBlocking {
        val client = CompletableDeferred<(ByteArray) -> Unit>()
        val stop = CompletableDeferred<Unit>()
        val bridge = EngineBridge(
            transport = object : EngineTransport {
                override val supportsBinaryRpc: Boolean = true

                override suspend fun sendBytes(data: ByteArray) {
                    val dec = CompactDecoder(data, 4, data.size)
                    if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
                    val enc = CompactEncoder()
                    enc.uint(BareRpcWire.TYPE_RESPONSE)
                    enc.uint(dec.uint())
                    enc.bool(true)
                    enc.uint(0L)
                    enc.utf8(message)
                    enc.utf8(code)
                    enc.int(0L)
                    client.await()(BareRpcWire.frame(enc.toByteArray()))
                }

                override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
                    client.complete(onBytes)
                    stop.await()
                }
            },
            onEvent = { _, _ -> },
        )
        val reader = launch(Dispatchers.IO) { bridge.read() }
        ActiveEngineBridge.set(bridge)
        try {
            val api = LoopbackApi { "http://peartube.ipc" }
            val host = object : PhoneLinkTvHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Phone"
                override suspend fun pairAccept(uri: String, phoneName: String) = api.pairAccept(uri, phoneName)
                override suspend fun pairApprove(requestId: String) = api.pairApprove(requestId)
                override suspend fun pairDeny(requestId: String, reason: String) = api.pairDeny(requestId, reason)
                override suspend fun pairCancel(reason: String) = api.pairCancel(reason)
            }
            val stepFlow = MutableStateFlow<PhoneLinkTvStep>(PhoneLinkTvStep.Scan)
            val controller = PhoneLinkTvController(this, MutableStateFlow(false), stepFlow, host)
            controller.open()
            controller.onQrScanned("peartube://pair/$validToken?m=c&pk=$validPk")
            withTimeout(5_000L) { stepFlow.first { it is PhoneLinkTvStep.Error } }
        } finally {
            ActiveEngineBridge.clearIf(bridge)
            stop.complete(Unit)
            reader.join()
        }
    }

    @Test
    fun aPhoneRemovedFromTheAccountReadsTheEnginesReasonAndNotThatTheTvIsOffline() {
        assertEquals(
            PhoneLinkTvStep.Error(removedText, canRescan = false),
            stepAfterEngineError(removedText, "device_removed"),
        )
    }

    /** Without the app's own RPC path, every call goes to the engine's HTTP address. */
    @Test
    fun theHttpPathCarriesTheEnginesReasonToo() = runBlocking {
        ActiveEngineBridge.current()?.let { ActiveEngineBridge.clearIf(it) }
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val answering = launch(Dispatchers.IO) {
            val body = JSONObject().put("error", removedText).put("code", "device_removed").toString()
            val reply =
                ("HTTP/1.1 400 Bad Request\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body")
                    .toByteArray()
            while (isActive) {
                val conn = runCatching { server.accept() }.getOrNull() ?: break
                conn.use {
                    val input = it.getInputStream().bufferedReader()
                    var length = 0
                    while (true) {
                        val line = input.readLine() ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Content-Length:", ignoreCase = true)) {
                            length = line.substringAfter(':').trim().toInt()
                        }
                    }
                    repeat(length) { input.read() }
                    it.getOutputStream().write(reply)
                }
            }
        }
        try {
            val api = LoopbackApi { "http://127.0.0.1:${server.localPort}" }
            val host = object : PhoneLinkTvHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Phone"
                override suspend fun pairAccept(uri: String, phoneName: String) = api.pairAccept(uri, phoneName)
                override suspend fun pairApprove(requestId: String) = api.pairApprove(requestId)
                override suspend fun pairDeny(requestId: String, reason: String) = api.pairDeny(requestId, reason)
                override suspend fun pairCancel(reason: String) = api.pairCancel(reason)
            }
            val stepFlow = MutableStateFlow<PhoneLinkTvStep>(PhoneLinkTvStep.Scan)
            val controller = PhoneLinkTvController(this, MutableStateFlow(false), stepFlow, host)
            controller.open()
            controller.onQrScanned("peartube://pair/$validToken?m=c&pk=$validPk")
            assertEquals(
                PhoneLinkTvStep.Error(removedText, canRescan = false),
                withTimeout(5_000L) { stepFlow.first { it is PhoneLinkTvStep.Error } },
            )
        } finally {
            answering.cancel()
            server.close()
        }
    }

    @Test
    fun aPhoneThatCouldNotBeCheckedReadsTryAgainAndCanScanAgain() {
        val text = "Could not check that this device is still linked. Try again."
        assertEquals(PhoneLinkTvStep.Error(text), stepAfterEngineError(text, "device_unchecked"))
    }

    @Test
    fun aNetworkFailureStillReadsThatTheTvCannotBeReached() {
        for ((message, code) in listOf("Could not reach the TV." to "", "socket hang up" to "ECONNRESET")) {
            assertEquals(
                PhoneLinkTvStep.Error(PhoneLinkTvLogic.ERROR_UNREACHABLE),
                stepAfterEngineError(message, code),
            )
        }
    }

    @Test
    fun aRemovalWhileTheCodeIsOnTheScreenReadsTheEnginesReason() {
        val sas = PhoneLinkTvStep.ConfirmSas(requestId = "req-1", sessionId = "sess-1", sasCode = "4817")
        assertEquals(
            PhoneLinkTvStep.Error(removedText, canRescan = false),
            PhoneLinkTvLogic.onRemotePairEvent(
                sas,
                PairEvent(type = "failed", sessionId = "sess-1", step = "removed", reason = removedText),
                activeSessionId = "sess-1",
            ),
        )
        assertEquals(
            PhoneLinkTvStep.Error(PhoneLinkTvLogic.ERROR_UNREACHABLE),
            PhoneLinkTvLogic.onRemotePairEvent(
                sas,
                PairEvent(type = "failed", sessionId = "sess-1", step = "deliver", reason = "socket hang up"),
                activeSessionId = "sess-1",
            ),
        )
    }

    @Test
    fun loopbackRoutesMapCandidatePairingAndEnsureVaultToHrpc() {
        val accept = mapLoopbackRouteToHrpc("POST", "/v1/pair/accept", JSONObject().put("uri", "peartube://pair/x"))
        assertEquals("pair.accept", accept?.first)
        assertEquals("peartube://pair/x", accept?.second?.optString("uri"))

        assertEquals("pair.start", mapLoopbackRouteToHrpc("POST", "/v1/pair/start", JSONObject().put("mode", "candidate"))?.first)
        assertEquals("pair.cancel", mapLoopbackRouteToHrpc("POST", "/v1/pair/cancel", JSONObject().put("reason", "cancelled"))?.first)
        assertEquals("pair.status", mapLoopbackRouteToHrpc("GET", "/v1/pair/status")?.first)
        assertEquals("pair.approve", mapLoopbackRouteToHrpc("POST", "/v1/pair/approve", JSONObject().put("requestId", "r1"))?.first)
        assertEquals("pair.deny", mapLoopbackRouteToHrpc("POST", "/v1/pair/deny", JSONObject().put("requestId", "r1"))?.first)
        assertEquals("identity.ensureVault", mapLoopbackRouteToHrpc("POST", "/v1/identity/ensure-vault")?.first)
    }
}
