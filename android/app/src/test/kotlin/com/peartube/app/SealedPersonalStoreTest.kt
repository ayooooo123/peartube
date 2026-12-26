package com.peartube.app

import org.json.JSONObject
import com.peartube.shared.DiscoverAccountKeyLogic
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import com.peartube.shared.SealedPersonalBlob
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import javax.crypto.KeyGenerator

class SealedPersonalStoreTest {
    private fun testAesKey() = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    @Test
    fun sealedWatchHistoryRoundTripsAndRejectsTamperingOrWrongKey() {
        val key = testAesKey()
        val otherKey = testAesKey()
        val history = mapOf(
            "ch1/movie-a" to WatchProgress(
                entryKey = "ch1/movie-a",
                id = "imdb:tt15239678",
                positionMs = 420_000L,
                durationMs = 9_960_000L,
                updatedAt = 1_765_000_000_000L,
                furthestMs = 600_000L,
            ),
        )

        val sealed = SealedPersonalBlob.sealString(SealedPersonalBlob.encodeWatchHistory(history), key)
        val raw = SealedPersonalBlob.openString(sealed, key)!!
        val restored = SealedPersonalBlob.decodeWatchHistory(raw)

        assertEquals(history, restored)
        assertNull(SealedPersonalBlob.openString(sealed, otherKey))
        val damaged = sealed.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 0xFF).toByte() }
        assertNull(SealedPersonalBlob.openString(damaged, key))
    }

    @Test
    fun mergeWatchHistoryKeepsNewerResumeAndMaxFurthest() {
        val local = mapOf(
            "ch1/ep1" to WatchProgress("ch1/ep1", "imdb:tt1", positionMs = 300_000L, durationMs = 2_400_000L, updatedAt = 2_000L, furthestMs = 900_000L),
        )
        val incoming = mapOf(
            "ch1/ep1" to WatchProgress("ch1/ep1", "imdb:tt1", positionMs = 450_000L, durationMs = 2_400_000L, updatedAt = 3_000L, furthestMs = 450_000L),
            "ch1/ep2" to WatchProgress("ch1/ep2", "imdb:tt2", positionMs = 120_000L, durationMs = 2_400_000L, updatedAt = 2_500L, furthestMs = 120_000L),
        )

        val merged = SealedPersonalBlob.mergeWatchHistory(local, incoming)
        assertEquals(2, merged.size)
        assertEquals(450_000L, merged["ch1/ep1"]?.positionMs)
        assertEquals(900_000L, merged["ch1/ep1"]?.furthestMs)
        assertEquals(120_000L, merged["ch1/ep2"]?.positionMs)
    }

    @Test
    fun sealedRecentWatchesSurviveRestartAndPreserveGenres() {
        val key = testAesKey()
        val older = RecentWatchEntry(
            id = "imdb:tt15239678",
            kind = "library",
            title = "Dune: Part Two",
            imdbId = "tt15239678",
            genres = listOf("Sci-Fi", "Adventure"),
            backdropUrl = "https://img.example/bg.jpg",
            positionMs = 100_000L,
            durationMs = 9_960_000L,
            watchedAtMs = 1_000L,
        )
        val newer = RecentWatchEntry(
            id = "imdb:tt15239678",
            kind = "library",
            title = "Dune: Part Two",
            imdbId = "tt15239678",
            positionMs = 500_000L,
            durationMs = 9_960_000L,
            watchedAtMs = 5_000L,
        )
        val ext = RecentWatchEntry(
            id = "extvid:https://youtube.com/watch?v=abc",
            kind = "external_video",
            title = "Creator Video",
            externalUrl = "https://youtube.com/watch?v=abc",
            source = "youtube",
            positionMs = 60_000L,
            durationMs = 600_000L,
            watchedAtMs = 6_000L,
        )

        val merged = SealedPersonalBlob.mergeRecentWatches(listOf(older), listOf(newer, ext))
        val sealed = SealedPersonalBlob.sealString(RecentWatchStoreLogic.toJsonString(merged), key)
        val restored = RecentWatchStoreLogic.fromJsonString(SealedPersonalBlob.openString(sealed, key)!!)

        assertEquals(2, restored.size)
        assertEquals("extvid:https://youtube.com/watch?v=abc", restored[0].id)
        assertEquals("imdb:tt15239678", restored[1].id)
        assertEquals(500_000L, restored[1].positionMs)
        assertEquals(listOf("Sci-Fi", "Adventure"), restored[1].genres)
        assertEquals("https://img.example/bg.jpg", restored[1].backdropUrl)
    }

    @Test
    fun discoverAccountKeyLogicAvoidsDoublePrefixAndPreservesChannelId() {
        assertEquals(
            "discover:youtube:UCSJ4gkVC6NrvII8umztf0Ow",
            DiscoverAccountKeyLogic.canonicalKey("youtube", "youtube:UCSJ4gkVC6NrvII8umztf0Ow"),
        )
        assertEquals(
            "discover:youtube:youtube:UCSJ4gkVC6NrvII8umztf0Ow",
            DiscoverAccountKeyLogic.legacyDoublePrefixedKey("youtube", "youtube:UCSJ4gkVC6NrvII8umztf0Ow"),
        )
        assertNull(
            DiscoverAccountKeyLogic.legacyDoublePrefixedKey("youtube", "UCSJ4gkVC6NrvII8umztf0Ow"),
        )
        assertEquals(
            "c/CreatorOne",
            DiscoverAccountKeyLogic.resolveChannelId("rumble", "rumble:c/CreatorOne", ""),
        )
        val payload = DiscoverAccountKeyLogic.buildAccountPayload(
            source = "youtube",
            id = "youtube:UCSJ4gkVC6NrvII8umztf0Ow",
            name = "Lofi Girl",
            url = "https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow",
            handle = "@LofiGirl",
            channelId = "",
            followedAt = 1_765_000_000_000L,
        )
        assertEquals("UCSJ4gkVC6NrvII8umztf0Ow", payload.getString("channelId"))
        assertEquals("youtube", payload.getString("source"))
        assertEquals(1_765_000_000_000L, payload.getLong("addedAt"))
    }

    private fun buildSyntheticAvatarPayload(avatarUrl: String): JSONObject {
        val method = runCatching {
            DiscoverAccountKeyLogic::class.java.getMethod(
                "buildAccountPayload",
                String::class.java, String::class.java, String::class.java,
                String::class.java, String::class.java, String::class.java,
                String::class.java, Long::class.javaPrimitiveType, Long::class.javaPrimitiveType,
            )
        }.getOrNull()
        assertNotNull("buildAccountPayload should accept an avatarUrl", method)
        return method!!.invoke(
            DiscoverAccountKeyLogic,
            "youtube",
            "youtube:UCsyntheticChannel123456",
            "Synthetic Channel",
            "https://www.youtube.com/channel/UCsyntheticChannel123456",
            "",
            "",
            avatarUrl,
            1_765_000_000_000L,
            System.currentTimeMillis(),
        ) as JSONObject
    }

    @Test
    fun discoverAccountPayloadPreservesExternalAvatarAndDropsLocalProxyPaths() {
        val external = buildSyntheticAvatarPayload("//img.example.test/synthetic-avatar.jpg")
        assertEquals("https://img.example.test/synthetic-avatar.jpg", external.getString("avatarUrl"))

        val proxied = buildSyntheticAvatarPayload("/v1/discover/thumb/0123456789abcdef0123")
        assertNull(proxied.opt("avatarUrl"))

        for (loopback in listOf(
            "http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123",
            "http://127.5.5.5/v1/discover/thumb/0123456789abcdef0123",
            "http://localhost:8174/v1/discover/thumb/0123456789abcdef0123",
            "http://[::1]:8174/v1/discover/thumb/0123456789abcdef0123",
            "http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123",
            "http://0.0.0.0/v1/discover/thumb/0123456789abcdef0123",
        )) {
            assertNull("loopback avatar must not enter the account payload: $loopback",
                buildSyntheticAvatarPayload(loopback).opt("avatarUrl"))
        }
    }
}
