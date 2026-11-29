package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingAndSyncModelTest {
    @Test
    fun parsesAccountSyncStatusWithBothPeerFieldNamesAndDefaults() {
        val full = AccountSyncStatus.from(
            JSONObject()
                .put("open", true)
                .put("writable", true)
                .put("blindMirror", false)
                .put("accountKey", "a".repeat(64))
                .put("authenticatedPeers", 3)
                .put("recordCount", 19)
                .put("lastSyncAt", 1764041234000L),
        )
        assertTrue(full.open)
        assertTrue(full.writable)
        assertFalse(full.blindMirror)
        assertEquals("a".repeat(64), full.accountKey)
        assertEquals(3, full.authenticatedPeers)
        assertEquals(19, full.recordCount)
        assertEquals(1764041234000L, full.lastSyncAt)

        val peerAlias = AccountSyncStatus.from(
            JSONObject()
                .put("open", true)
                .put("blindMirror", true)
                .put("peers", 2),
        )
        assertTrue(peerAlias.open)
        assertTrue(peerAlias.blindMirror)
        assertEquals(2, peerAlias.authenticatedPeers)

        val empty = AccountSyncStatus.from(null)
        assertFalse(empty.open)
        assertFalse(empty.writable)
        assertEquals(0, empty.authenticatedPeers)
        assertEquals(0, empty.recordCount)
        assertEquals("", empty.accountKey)
    }

    @Test
    fun parsesFullAccountStateAcrossAllSyncedNamespaces() {
        val ch1 = "1".repeat(64)
        val ch2 = "2".repeat(64)
        val json = JSONObject()
            .put(
                "sources",
                JSONArray().put(
                    JSONObject()
                        .put("key", ch1.uppercase())
                        .put("kind", "channel")
                        .put("alias", "Living Room Relay"),
                ),
            )
            .put(
                "watchHistory",
                JSONObject()
                    .put(
                        "imdb:tt0133093/abc",
                        JSONObject()
                            .put("key", "imdb:tt0133093/abc")
                            .put("id", "imdb:tt0133093")
                            .put("positionMs", 1_234_500L)
                            .put("durationMs", 8_160_000L)
                            .put("updatedAt", 1764042000000L),
                    )
                    .put(
                        "clip:legacy",
                        JSONObject()
                            .put("entryKey", "clip:legacy")
                            .put("id", "clip:legacy")
                            .put("positionMs", 45_000L)
                            .put("durationMs", 120_000L)
                            .put("updatedAt", 1764041000000L),
                    ),
            )
            .put(
                "musicState",
                JSONObject()
                    .put("trackKey", "album:123/s01e02")
                    .put("queueKeys", JSONArray().put("album:123/s01e01").put("album:123/s01e02"))
                    .put("index", 1)
                    .put("positionMs", 64_000L)
                    .put("updatedAt", 1764042100000L),
            )
            .put(
                "discoverCreators",
                JSONArray().put(
                    JSONObject()
                        .put("source", "youtube")
                        .put("id", "UC12345")
                        .put("name", "Synth Lab")
                        .put("url", "https://youtube.com/@synthlab")
                        .put("handle", "@synthlab")
                        .put("addedAt", 1764040500000L),
                ),
            )
            .put(
                "accessKeys",
                JSONObject().put(
                    "$ch2:3",
                    JSONObject()
                        .put("channel", ch2)
                        .put("epoch", 3)
                        .put("key", "f".repeat(64)),
                ),
            )
            .put(
                "soulseek",
                JSONObject()
                    .put("username", "vinyl_collector")
                    .put("password", "secret-pass")
                    .put("server", "server.slsknet.org:2242")
                    .put("sharePublicMusic", true),
            )
            .put(
                "visitedShelves",
                JSONArray().put(
                    JSONObject()
                        .put("peer", "crate_digger")
                        .put("folderCount", 42)
                        .put("visitedAt", 1764041900000L),
                ),
            )
            .put(
                "networkPrefs",
                JSONObject()
                    .put("privateRouting", true)
                    .put("relayThrough", JSONArray().put("b".repeat(64)))
                    .put("bootstrap", JSONArray().put("10.0.10.10:49737")),
            )

        val state = AccountState.from(json)
        assertEquals(1, state.sources.size)
        assertEquals(ch1, state.sources[0].key)
        assertEquals("Living Room Relay", state.sources[0].alias)

        assertEquals(2, state.watchHistory.size)
        val matrix = state.watchHistory["imdb:tt0133093/abc"]
        assertNotNull(matrix)
        assertEquals(1_234_500L, matrix?.positionMs)
        assertEquals(8_160_000L, matrix?.durationMs)
        assertEquals(45_000L, state.watchHistory["clip:legacy"]?.positionMs)

        val music = state.musicState
        assertNotNull(music)
        assertEquals("album:123/s01e02", music?.trackKey)
        assertEquals(listOf("album:123/s01e01", "album:123/s01e02"), music?.queueKeys)
        assertEquals(1, music?.index)
        assertEquals(64_000L, music?.positionMs)

        assertEquals(1, state.discoverCreators.size)
        assertEquals("youtube", state.discoverCreators[0].source)
        assertEquals("Synth Lab", state.discoverCreators[0].name)
        assertEquals(1764040500000L, state.discoverCreators[0].followedAt)
        assertTrue(state.discoverCreators[0].followed)

        assertEquals(1, state.accessKeys.size)
        val pass = state.accessKeys["$ch2:3"]
        assertEquals(3L, pass?.epoch)
        assertEquals("f".repeat(64), pass?.key)

        assertEquals("vinyl_collector", state.soulseek?.username)
        assertEquals("secret-pass", state.soulseek?.password)
        assertTrue(state.soulseek?.sharePublicMusic == true)

        assertEquals(1, state.visitedShelves.size)
        assertEquals("crate_digger", state.visitedShelves[0].peer)
        assertEquals(42, state.visitedShelves[0].folderCount)

        assertTrue(state.networkPrefs?.privateRouting == true)
        assertEquals(listOf("b".repeat(64)), state.networkPrefs?.relayThrough)
        assertEquals(listOf("10.0.10.10:49737"), state.networkPrefs?.bootstrap)

        val empty = AccountState.from(null)
        assertTrue(empty.sources.isEmpty())
        assertTrue(empty.watchHistory.isEmpty())
        assertNull(empty.musicState)
        assertNull(empty.soulseek)
        assertNull(empty.networkPrefs)
    }

    @Test
    fun parsesPairStatusPendingRequestJoiningAndJoinResult() {
        val inviterJson = JSONObject()
            .put("active", true)
            .put("sessionId", "1234567890abcdef1234567890abcdef")
            .put("uri", "peartube://pair/AAAA?pk=${"c".repeat(64)}")
            .put("code", "PT-ABCD-EFGH-JKMN")
            .put("expiresAt", 1764045000000L)
            .put(
                "pendingRequest",
                JSONObject()
                    .put("requestId", "req-42")
                    .put("deviceName", "Pixel 9")
                    .put("sasCode", "4821")
                    .put("channelWriterKey", "d".repeat(64)),
            )

        val status = PairStatus.from(inviterJson)
        assertTrue(status.active)
        assertEquals("1234567890abcdef1234567890abcdef", status.sessionId)
        assertEquals("PT-ABCD-EFGH-JKMN", status.code)
        assertEquals(1764045000000L, status.expiresAt)
        assertNull(status.joining)

        val pending = status.pendingRequest
        assertNotNull(pending)
        assertEquals("req-42", pending?.requestId)
        assertEquals("Pixel 9", pending?.deviceName)
        assertEquals("4821", pending?.sasCode)
        assertEquals("d".repeat(64), pending?.channelWriterKey)

        val candidateJson = JSONObject()
            .put("active", false)
            .put(
                "joining",
                JSONObject()
                    .put("sasCode", "4821")
                    .put("deviceName", "Pixel 9")
                    .put("startedAt", 1764044700000L),
            )
        val joiningStatus = PairStatus.from(candidateJson)
        assertFalse(joiningStatus.active)
        assertNull(joiningStatus.pendingRequest)
        assertEquals("4821", joiningStatus.joining?.sasCode)
        assertEquals("Pixel 9", joiningStatus.joining?.deviceName)

        val joinResult = PairJoinResult.from(
            JSONObject()
                .put("paired", true)
                .put("sasCode", "4821")
                .put("mnemonic", "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about")
                .put("channelKey", "e".repeat(64))
                .put("accountKey", "f".repeat(64))
                .put("inviterName", "MacBook Pro")
                .put("reopenNeeded", true),
        )
        assertTrue(joinResult.paired)
        assertEquals("4821", joinResult.sasCode)
        assertEquals("e".repeat(64), joinResult.channelKey)
        assertEquals("f".repeat(64), joinResult.accountKey)
        assertEquals("MacBook Pro", joinResult.inviterName)
        assertTrue(joinResult.reopenNeeded)

        val fallbackWriter = PairPendingRequest.from(
            JSONObject()
                .put("requestId", "req-99")
                .put("sasCode", "0042")
                .put("writerKey", "9".repeat(64)),
        )
        assertEquals("New Device", fallbackWriter?.deviceName)
        assertEquals("9".repeat(64), fallbackWriter?.channelWriterKey)

        assertTrue(isPairInviteInput("peartube://pair/abc123?pk=deadbeef"))
        assertTrue(isPairInviteInput("PT-ABCD-EFGH-JKMN-PQRS-TVWX"))
        assertFalse(isPairInviteInput("peartube://channel/${"a".repeat(64)}"))
        assertFalse(isPairInviteInput("https://example.com"))
    }

    @Test
    fun parsesMasterSeedPairJoinResultAndLegacyMnemonicFallback() {
        val seedHex = "ab".repeat(32)
        val modern = PairJoinResult.from(
            JSONObject()
                .put("paired", true)
                .put("sasCode", "9012")
                .put("masterSeed", seedHex)
                .put("channelKey", "c".repeat(64))
                .put("accountKey", "d".repeat(64))
                .put("inviterName", "Home Mac")
                .put("reopenNeeded", true),
        )
        assertTrue(modern.paired)
        assertTrue(modern.hasSecret)
        assertEquals(seedHex, modern.masterSeed)
        assertEquals("", modern.mnemonic)
        assertEquals("c".repeat(64), modern.channelKey)
        assertEquals("d".repeat(64), modern.accountKey)

        // When both masterSeed and mnemonic appear, masterSeed wins and mnemonic is ignored.
        val both = PairJoinResult.from(
            JSONObject()
                .put("paired", true)
                .put("masterSeed", seedHex)
                .put("mnemonic", "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"),
        )
        assertEquals(seedHex, both.masterSeed)
        assertEquals("", both.mnemonic)
        assertTrue(both.hasSecret)

        // Legacy peer fallback when masterSeed is absent.
        val legacy = PairJoinResult.from(
            JSONObject()
                .put("paired", true)
                .put("mnemonic", "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"),
        )
        assertEquals("", legacy.masterSeed)
        assertTrue(legacy.mnemonic.startsWith("abandon "))
        assertTrue(legacy.hasSecret)

        val empty = PairJoinResult.from(JSONObject().put("paired", true))
        assertFalse(empty.hasSecret)
    }

    @Test
    fun parsesRecoveryPhraseDraftAndAccountMetaSources() {
        val phrase = "abandon ability able about above absent absorb abstract absurd abuse access accident"
        val draft = RecoveryPhraseDraft.from(
            JSONObject()
                .put("mnemonic", phrase)
                .put("channelKey", "1".repeat(64))
                .put("accountKey", "2".repeat(64)),
        )
        assertEquals(phrase, draft.mnemonic)
        assertEquals(12, draft.words.size)
        assertEquals("abandon", draft.words.first())
        assertEquals("accident", draft.words.last())
        assertEquals("1".repeat(64), draft.channelKey)
        assertEquals("2".repeat(64), draft.accountKey)

        val nullDraft = RecoveryPhraseDraft.from(null)
        assertEquals("", nullDraft.mnemonic)
        assertTrue(nullDraft.words.isEmpty())

        val metaKey = "3".repeat(64)
        val state = AccountState.from(
            JSONObject().put(
                "metaSources",
                JSONArray()
                    .put("peartube://meta/$metaKey")
                    .put(JSONObject().put("key", "4".repeat(64)))
                    .put(JSONObject().put("uri", "peartube://meta/${"5".repeat(64)}")),
            ),
        )
        assertEquals(
            listOf(
                "peartube://meta/$metaKey",
                "4".repeat(64),
                "peartube://meta/${"5".repeat(64)}",
            ),
            state.metaSources,
        )
    }
}
