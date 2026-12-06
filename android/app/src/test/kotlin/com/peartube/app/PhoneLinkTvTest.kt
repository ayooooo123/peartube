package com.peartube.app

import com.peartube.shared.mapLoopbackRouteToHrpc
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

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

        // Reject missing pk
        assertTrue(parseCandidatePairUri("peartube://pair/$validToken?m=c").isFailure)

        // Reject non-64-hex pk
        assertTrue(parseCandidatePairUri("peartube://pair/$validToken?m=c&pk=1234abcd").isFailure)
        assertTrue(parseCandidatePairUri("peartube://pair/$validToken?m=c&pk=${"z".repeat(64)}").isFailure)

        // Reject inviter URI missing m=c
        assertTrue(parseCandidatePairUri("peartube://pair/$validToken?pk=$validPk").isFailure)

        // Reject 8-char short codes and PT- short codes (QR-only!)
        assertTrue(parseCandidatePairUri("ABCD-1234").isFailure)
        assertTrue(parseCandidatePairUri("PT-ABCD-EFGH-IJKL-MNOP").isFailure)

        // Reject wrong payload length (not 48 decoded bytes)
        assertTrue(parseCandidatePairUri("peartube://pair/AAAA?m=c&pk=$validPk").isFailure)
    }

    @Test
    fun linkTvStateFlowHandlesHappyPathVaultLockedAndFriendlyErrors() {
        // Locked vault prompts unlock first
        assertEquals(PhoneLinkTvStep.VaultLocked, PhoneLinkTvLogic.initialStep(vaultLocked = true))
        assertEquals(PhoneLinkTvStep.Scan, PhoneLinkTvLogic.initialStep(vaultLocked = false))

        // Invalid short code stays rejected with friendly message
        val (badStep, badParsed) = PhoneLinkTvLogic.onQrScanned("PT-1234-5678", vaultLocked = false)
        assertEquals(null, badParsed)
        assertEquals(PhoneLinkTvLogic.ERROR_INVALID_QR, (badStep as PhoneLinkTvStep.Error).message)

        // Valid QR -> Connecting -> ConfirmSas -> Linking -> Success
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

        // Friendly errors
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
