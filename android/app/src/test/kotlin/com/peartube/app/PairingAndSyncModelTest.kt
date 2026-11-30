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

    @Test
    fun accountMusicStateRoundTripsAllElevenFieldsAndFinishedEmptyQueue() {
        val full = AccountMusicState(
            trackKey = "album:abc/s01e02",
            queueKeys = listOf("album:abc/s01e01", "album:abc/s01e02", "album:abc/s01e03"),
            order = listOf(1, 2, 0),
            index = 0,
            positionMs = 91_250L,
            sourceLabel = "Midnight Mix",
            shuffle = true,
            repeatMode = "all",
            pausedForVideo = true,
            finished = false,
            updatedAt = 1764043333000L,
        )
        val json = full.toJson()
        val parsed = AccountMusicState.from(json)
        assertNotNull(parsed)
        assertEquals(full.trackKey, parsed?.trackKey)
        assertEquals(full.queueKeys, parsed?.queueKeys)
        assertEquals(listOf(1, 2, 0), parsed?.order)
        assertEquals(0, parsed?.index)
        assertEquals(91_250L, parsed?.positionMs)
        assertEquals("Midnight Mix", parsed?.sourceLabel)
        assertTrue(parsed?.shuffle == true)
        assertEquals("all", parsed?.repeatMode)
        assertTrue(parsed?.pausedForVideo == true)
        assertFalse(parsed?.finished == true)
        assertEquals(1764043333000L, parsed?.updatedAt)

        val finishedOnly = AccountMusicState.from(
            JSONObject()
                .put("trackKey", "")
                .put("queueKeys", JSONArray())
                .put("order", JSONArray())
                .put("index", 0)
                .put("positionMs", 0L)
                .put("sourceLabel", "")
                .put("shuffle", false)
                .put("repeatMode", "one")
                .put("pausedForVideo", false)
                .put("finished", true)
                .put("updatedAt", 1764044444000L),
        )
        assertNotNull(finishedOnly)
        assertTrue(finishedOnly?.finished == true)
        assertEquals("one", finishedOnly?.repeatMode)
        assertEquals(1764044444000L, finishedOnly?.updatedAt)
    }

    @Test
    fun parsesAccountMergePlanAndOpenUriAccessFields() {
        val ch1 = "a".repeat(64)
        val ch2 = "b".repeat(64)
        val ch3 = "c".repeat(64)
        val epochKey = "d".repeat(64)
        val planJson = JSONObject()
            .put(
                "sources",
                JSONObject()
                    .put(
                        "add",
                        JSONArray().put(
                            JSONObject()
                                .put("key", ch1.uppercase())
                                .put("kind", "channel")
                                .put("alias", "Studio"),
                        ),
                    )
                    .put(
                        "updateAlias",
                        JSONArray().put(
                            JSONObject()
                                .put("key", ch2)
                                .put("alias", "Renamed Relay"),
                        ),
                    )
                    .put("remove", JSONArray().put(ch3)),
            )
            .put(
                "watchHistory",
                JSONObject()
                    .put(
                        "put",
                        JSONArray().put(
                            JSONObject()
                                .put("entryKey", "imdb:tt0133093/main")
                                .put("key", "imdb:tt0133093/main")
                                .put("id", "imdb:tt0133093")
                                .put("positionMs", 420_000L)
                                .put("durationMs", 7_200_000L)
                                .put("updatedAt", 1764045000000L),
                        ),
                    )
                    .put("remove", JSONArray().put("clip:deleted")),
            )
            .put(
                "musicState",
                JSONObject()
                    .put(
                        "apply",
                        JSONObject()
                            .put("trackKey", "album:1/s01e01")
                            .put("queueKeys", JSONArray().put("album:1/s01e01"))
                            .put("order", JSONArray().put(0))
                            .put("index", 0)
                            .put("positionMs", 15_000L)
                            .put("sourceLabel", "Album One")
                            .put("shuffle", true)
                            .put("repeatMode", "one")
                            .put("pausedForVideo", false)
                            .put("finished", false)
                            .put("updatedAt", 1764045100000L),
                    )
                    .put("deferred", false),
            )
            .put(
                "discoverCreators",
                JSONObject()
                    .put(
                        "follow",
                        JSONArray().put(
                            JSONObject()
                                .put("source", "youtube")
                                .put("id", "UC999")
                                .put("name", "Analog Tape")
                                .put("url", "https://youtube.com/@analogtape")
                                .put("handle", "@analogtape")
                                .put("addedAt", 1764045200000L),
                        ),
                    )
                    .put(
                        "remove",
                        JSONArray().put(
                            JSONObject()
                                .put("key", "discover:youtube:UC111")
                                .put("source", "youtube")
                                .put("id", "UC111")
                                .put("url", "https://youtube.com/@old"),
                        ),
                    ),
            )
            .put(
                "accessKeys",
                JSONObject()
                    .put(
                        "add",
                        JSONArray().put(
                            JSONObject()
                                .put("id", "$ch2:4")
                                .put("channel", ch2)
                                .put("epoch", 4)
                                .put("key", epochKey)
                                .put("passUri", "peartube://access/$ch2:4:$epochKey")
                                .put("updatedAt", 1764045300000L),
                        ),
                    )
                    .put("remove", JSONArray().put("$ch3:1")),
            )
            .put(
                "soulseek",
                JSONObject().put(
                    "apply",
                    JSONObject()
                        .put("username", "crate_user")
                        .put("password", "pw")
                        .put("server", "server.slsknet.org:2242")
                        .put("sharePublicMusic", true)
                        .put("updatedAt", 1764045400000L),
                ),
            )
            .put(
                "visitedShelves",
                JSONObject()
                    .put(
                        "list",
                        JSONArray().put(
                            JSONObject()
                                .put("peer", "tape_room")
                                .put("label", "tape_room")
                                .put("visitedAt", 1764045500000L)
                                .put("folderCount", 12),
                        ),
                    )
                    .put("changed", true),
            )
            .put(
                "networkPrefs",
                JSONObject()
                    .put(
                        "apply",
                        JSONObject()
                            .put("privateRouting", true)
                            .put("relayThrough", JSONArray().put("e".repeat(64)))
                            .put("bootstrap", JSONArray().put("10.0.10.10:49737"))
                            .put("updatedAt", 1764045600000L),
                    )
                    .put("restartNeeded", true),
            )

        val plan = AccountMergePlan.from(planJson)
        assertEquals(1, plan.sources.add.size)
        assertEquals(ch1, plan.sources.add[0].key)
        assertEquals("Studio", plan.sources.add[0].alias)
        assertEquals(1, plan.sources.updateAlias.size)
        assertEquals(ch2, plan.sources.updateAlias[0].key)
        assertEquals("Renamed Relay", plan.sources.updateAlias[0].alias)
        assertEquals(listOf(ch3), plan.sources.remove)

        assertEquals(1, plan.watchHistory.put.size)
        assertEquals("imdb:tt0133093/main", plan.watchHistory.put[0].entryKey)
        assertEquals(420_000L, plan.watchHistory.put[0].positionMs)
        assertEquals(listOf("clip:deleted"), plan.watchHistory.remove)

        assertNotNull(plan.musicState.apply)
        assertFalse(plan.musicState.deferred)
        assertEquals("Album One", plan.musicState.apply?.sourceLabel)
        assertEquals("one", plan.musicState.apply?.repeatMode)
        assertTrue(plan.musicState.apply?.shuffle == true)

        assertEquals(1, plan.discoverCreators.follow.size)
        assertEquals("UC999", plan.discoverCreators.follow[0].id)
        assertEquals(1764045200000L, plan.discoverCreators.follow[0].followedAt)
        assertEquals(1, plan.discoverCreators.remove.size)
        assertEquals("UC111", plan.discoverCreators.remove[0].id)

        assertEquals(1, plan.accessKeys.add.size)
        assertEquals("$ch2:4", plan.accessKeys.add[0].id)
        assertEquals("peartube://access/$ch2:4:$epochKey", plan.accessKeys.add[0].passUri)
        assertEquals(listOf("$ch3:1"), plan.accessKeys.remove)

        assertEquals("crate_user", plan.soulseek.apply?.username)
        assertTrue(plan.soulseek.apply?.sharePublicMusic == true)

        assertTrue(plan.visitedShelves.changed)
        assertEquals(1, plan.visitedShelves.list.size)
        assertEquals("tape_room", plan.visitedShelves.list[0].peer)

        assertTrue(plan.networkPrefs.restartNeeded)
        assertTrue(plan.networkPrefs.apply?.privateRouting == true)
        assertEquals(listOf("e".repeat(64)), plan.networkPrefs.apply?.relayThrough)

        val openRes = OpenUriResult.from(
            JSONObject()
                .put("action", "access")
                .put("channel", ch2.uppercase())
                .put("epoch", 4)
                .put("key", epochKey.uppercase())
                .put("source", JSONObject().put("key", ch2).put("kind", "channel")),
        )
        assertEquals("access", openRes.action)
        assertEquals(ch2, openRes.channel)
        assertEquals(4L, openRes.epoch)
        assertEquals(epochKey, openRes.key)
        assertEquals(ch2, openRes.source?.key)
    }
}
