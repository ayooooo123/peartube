package com.peartube.receiver

import com.peartube.app.AccountState
import com.peartube.app.AccountSyncStatus
import com.peartube.app.Entry
import com.peartube.app.LibraryCatalog
import com.peartube.app.PairJoinResult
import com.peartube.app.PendingLocalMigration
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.app.VaultStatus
import com.peartube.app.WatchProgress
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvNavigationAndSyncTest {
    @Test
    fun navigationStateAndBackPrecedenceFollowsLeanbackRules() {
        var nav = TvNavState()
        assertEquals(TvTab.Home, nav.activeTab)
        assertEquals(TvRoute.Main, nav.currentRoute)
        assertNull(TvStateLogic.navigateBack(nav))

        nav = TvStateLogic.selectTab(nav, TvTab.Discover)
        assertEquals(TvTab.Discover, nav.activeTab)

        val detail = TvRoute.TitleDetail(imdbId = "tt0133093", type = "movie", fallbackTitle = "The Matrix")
        nav = TvStateLogic.pushRoute(nav, detail)
        assertEquals(detail, nav.currentRoute)

        nav = TvStateLogic.openOverlay(nav, TvOverlay.SourcesPicker)
        assertEquals(TvOverlay.SourcesPicker, nav.overlay)

        // 1. Back dismisses overlay first
        val step1 = TvStateLogic.navigateBack(nav)
        assertEquals(TvOverlay.None, step1?.overlay)
        assertEquals(detail, step1?.currentRoute)

        // 2. Back pops detail route back to Main
        val step2 = TvStateLogic.navigateBack(step1 ?: nav)
        assertEquals(TvRoute.Main, step2?.currentRoute)
        assertEquals(TvTab.Discover, step2?.activeTab)

        // 3. Back from non-Home tab returns to Home
        val step3 = TvStateLogic.navigateBack(step2 ?: nav)
        assertEquals(TvTab.Home, step3?.activeTab)

        // 4. Back at root Home returns null
        assertNull(TvStateLogic.navigateBack(step3 ?: nav))
    }

    @Test
    fun castStateReportingIsRestrictedToCastPlaybackKindOnly() {
        assertTrue(TvStateLogic.shouldReportCastState(TvPlaybackKind.Cast))
        assertFalse(TvStateLogic.shouldReportCastState(TvPlaybackKind.Local))
        assertFalse(TvStateLogic.shouldReportCastState(TvPlaybackKind.External))
        assertFalse(TvStateLogic.shouldReportCastState(null))
    }

    @Test
    fun mergesWatchHistoryLastWriteWinsAndRemoteSourcesExcludingOwnChannel() {
        val localWatch = mapOf(
            "k1" to WatchProgress("k1", "imdb:tt0133093", positionMs = 50_000L, durationMs = 120_000L, updatedAt = 200L),
            "k2" to WatchProgress("k2", "imdb:tt0083658", positionMs = 10_000L, durationMs = 100_000L, updatedAt = 100L),
        )
        val remoteWatch = mapOf(
            "k1" to WatchProgress("k1", "imdb:tt0133093", positionMs = 20_000L, durationMs = 120_000L, updatedAt = 150L), // older -> ignored
            "k2" to WatchProgress("k2", "imdb:tt0083658", positionMs = 75_000L, durationMs = 100_000L, updatedAt = 300L), // newer -> wins
            "k3" to WatchProgress("k3", "imdb:tt0816692", positionMs = 30_000L, durationMs = 180_000L, updatedAt = 250L), // new -> added
        )
        val (mergedWatch, watchChanged) = TvStateLogic.mergeWatchHistory(localWatch, remoteWatch)
        assertTrue(watchChanged)
        assertEquals(50_000L, mergedWatch["k1"]?.positionMs)
        assertEquals(75_000L, mergedWatch["k2"]?.positionMs)
        assertEquals(30_000L, mergedWatch["k3"]?.positionMs)

        val ownKey = "a".repeat(64)
        val friendKey = "b".repeat(64)
        val curSettings = Settings(tracker = ownKey, sources = listOf(SourceSpec(key = friendKey, alias = "")))
        val remoteSources = listOf(
            SourceSpec(key = ownKey.uppercase(), alias = "Self"),
            SourceSpec(key = friendKey, alias = "Home Relay"),
            SourceSpec(key = "c".repeat(64), alias = "Studio"),
        )
        val (nextSettings, added, srcChanged) = TvStateLogic.mergeRemoteSources(curSettings, ownKey, remoteSources)
        assertTrue(srcChanged)
        assertEquals(1, added.size)
        assertEquals("c".repeat(64), added[0].key)
        assertEquals(2, nextSettings.sources.size)
        assertEquals("Home Relay", nextSettings.sources.first { it.key == friendKey }.alias)
    }

    @Test
    fun canonicalExternalIdAndSettingsForDiskAndSearchFiltering() {
        assertEquals(
            "imdb:tt0903747:s02e05",
            TvStateLogic.buildCanonicalExternalId(id = "", imdbId = "tt0903747", season = 2, episode = 5),
        )
        assertEquals(
            "imdb:tt0903747:s01e01",
            TvStateLogic.buildCanonicalExternalId(id = "imdb:tt0903747:s01e01", imdbId = "tt0903747", season = 1, episode = 1),
        )

        val rawSettings = Settings(
            tracker = "a".repeat(64),
            mnemonic = "word ".repeat(12).trim(),
            sources = listOf(SourceSpec("b".repeat(64), alias = "Peer")),
            relayThrough = listOf("c".repeat(64)),
            bootstrap = listOf("1.2.3.4:49737"),
            lanDiscovery = true,
            privateRouting = true,
            cacheMaxGb = 15,
        )
        val diskSettings = rawSettings.forDisk(vaultConfigured = true)
        assertEquals("", diskSettings.mnemonic)
        assertTrue(diskSettings.sources.isEmpty())
        assertTrue(diskSettings.relayThrough.isEmpty())
        assertTrue(diskSettings.bootstrap.isEmpty())
        assertTrue(diskSettings.privateRouting)
        assertEquals(15, diskSettings.cacheMaxGb)

        val entries = listOf(
            Entry(key = "k1", id = "imdb:tt0133093", title = "The Matrix", size = 1000L, sha256 = "", local = true, streamUrl = "http://127.0.0.1/1"),
            Entry(key = "k2", id = "clip:nature", title = "Alpine Sunrise", size = 500L, sha256 = "", local = true, streamUrl = "http://127.0.0.1/2"),
        )
        val catalog = LibraryCatalog.build(entries)
        val hits = TvStateLogic.filterLibraryTiles(catalog, "matrix")
        assertEquals(1, hits.size)
        assertEquals("The Matrix", hits[0].title)

        val syncSt = AccountSyncStatus.from(JSONObject().put("open", true).put("writable", true).put("recordCount", 4))
        assertTrue(syncSt.open)
        assertTrue(syncSt.writable)
        assertEquals(4, syncSt.recordCount)

        val pairJoin = PairJoinResult.from(
            JSONObject()
                .put("paired", true)
                .put("masterSeed", "d".repeat(64))
                .put("channelKey", "e".repeat(64))
                .put("reopenNeeded", true),
        )
        assertTrue(pairJoin.paired)
        assertTrue(pairJoin.hasSecret)
        assertTrue(pairJoin.reopenNeeded)

        val accState = AccountState.from(
            JSONObject().put(
                "sources",
                JSONArray().put(JSONObject().put("key", "f".repeat(64)).put("alias", "NAS")),
            ),
        )
        assertEquals(1, accState.sources.size)
    }

    @Test
    fun streamCloseSnapshotIsolationPreventsCastLocalContamination() {
        val localEntry = Entry(
            key = "local-1",
            id = "imdb:tt0133093",
            title = "The Matrix",
            size = 1_000_000L,
            sha256 = "",
            local = true,
            streamUrl = "http://127.0.0.1:8174/v1/blob/1",
        )
        val localPlay = TvActivePlayback(
            kind = TvPlaybackKind.Local,
            title = "The Matrix",
            streamUrl = localEntry.streamUrl,
            entry = localEntry,
        )
        val castPlay = TvActivePlayback(
            kind = TvPlaybackKind.Cast,
            title = "Cast Stream",
            streamUrl = "http://127.0.0.1:8175/cast/1",
            castCommandSeq = 42L,
        )

        // 1. Local preempted by Cast -> close action uses closing Local snapshot, saves WatchProgress, no Cast idle
        val preemptLocal = TvStateLogic.planStreamClose(
            handle = 101L,
            closingPlayback = localPlay,
            positionMs = 45_000L,
            durationMs = 120_000L,
        )
        assertEquals(localEntry, preemptLocal.saveWatchEntry)
        assertEquals(45_000L, preemptLocal.savePositionMs)
        assertEquals(120_000L, preemptLocal.saveDurationMs)
        assertFalse(preemptLocal.reportCastIdle)

        // 2. Cast replaced by Local -> reports Cast idle and NEVER writes Cast position to WatchProgress
        val replaceCast = TvStateLogic.planStreamClose(
            handle = 102L,
            closingPlayback = castPlay,
            positionMs = 88_000L,
            durationMs = 200_000L,
        )
        assertNull(replaceCast.saveWatchEntry)
        assertTrue(replaceCast.reportCastIdle)

        // 3. Activity recreation (allowReportCastIdle = false) suppresses Cast idle report
        val recreateCast = TvStateLogic.planStreamClose(
            handle = 102L,
            closingPlayback = castPlay,
            positionMs = 88_000L,
            durationMs = 200_000L,
            allowReportCastIdle = false,
        )
        assertNull(recreateCast.saveWatchEntry)
        assertFalse(recreateCast.reportCastIdle)

        // 4. Zero handle is a no-op
        val closed = TvStateLogic.planStreamClose(
            handle = 0L,
            closingPlayback = localPlay,
            positionMs = 45_000L,
            durationMs = 120_000L,
        )
        assertNull(closed.saveWatchEntry)
        assertFalse(closed.reportCastIdle)
    }

    @Test
    fun searchSaveTargetLinkedChannelReopenAndVaultReopenHelpers() {
        assertEquals("relay", TvStateLogic.resolveSaveTarget(null, searchResultHomeRelay = false, configHomeRelay = true))
        assertEquals("local", TvStateLogic.resolveSaveTarget("local", searchResultHomeRelay = true, configHomeRelay = true))
        assertEquals("relay", TvStateLogic.resolveSaveTarget("relay", searchResultHomeRelay = false, configHomeRelay = false))
        assertEquals("local", TvStateLogic.resolveSaveTarget(null, searchResultHomeRelay = false, configHomeRelay = false))

        assertTrue(TvStateLogic.needsLinkedChannelReopen(initialResolvedChannel = "", startedChannel = "a".repeat(64)))
        assertFalse(TvStateLogic.needsLinkedChannelReopen(initialResolvedChannel = "a".repeat(64), startedChannel = "a".repeat(64)))
        assertFalse(TvStateLogic.needsLinkedChannelReopen(initialResolvedChannel = "", startedChannel = ""))

        val lockedOutcome = TvStateLogic.evaluatePostReopenVault(
            wasConfiguredAndUnlocked = true,
            reopenedStatus = VaultStatus(configured = true, locked = true),
        )
        assertTrue(lockedOutcome.requiresManualUnlock)
        assertTrue(!lockedOutcome.notice.isNullOrBlank())

        val unlockedOutcome = TvStateLogic.evaluatePostReopenVault(
            wasConfiguredAndUnlocked = true,
            reopenedStatus = VaultStatus(configured = true, locked = false),
        )
        assertFalse(unlockedOutcome.requiresManualUnlock)
        assertNull(unlockedOutcome.notice)

        val pendingMig = PendingLocalMigration(
            masterSeed = "a".repeat(64),
            channelKey = "b".repeat(64),
            localEntryCount = 3,
        )
        val failedMig = TvStateLogic.finishLocalMigration(pendingMig, "Network timeout")
        assertEquals(pendingMig, failedMig.pending)
        assertEquals("Network timeout", failedMig.error)

        val okMig = TvStateLogic.finishLocalMigration(pendingMig, null)
        assertNull(okMig.pending)
        assertNull(okMig.error)
    }

    @Test
    fun externalSavePreservesPlaybackSessionIdWhileNewSessionsGetDistinctIds() {
        val extSession = ActiveExternalPlayback(
            token = "tok-ext-1",
            id = "imdb:tt0133093",
            title = "The Matrix",
            year = 1999,
            provider = "realdebrid",
            canSaveToPearTube = true,
            homeRelayConfigured = true,
            saved = false,
            savedTarget = null,
        )
        val firstPlay = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "The Matrix",
            streamUrl = "http://127.0.0.1:8174/v1/external/stream/tok-ext-1",
            external = extSession,
        )

        // Mismatched token must not mutate saved state
        val mismatched = TvStateLogic.markExternalSaved(firstPlay, token = "tok-other", savedTarget = "relay")
        assertEquals(firstPlay, mismatched)
        assertFalse(mismatched?.external?.saved == true)

        // Matching token updates saved + savedTarget while preserving sessionId, streamUrl, and kind
        val savedPlay = TvStateLogic.markExternalSaved(firstPlay, token = "tok-ext-1", savedTarget = "relay")
        assertEquals(firstPlay.sessionId, savedPlay?.sessionId)
        assertEquals(firstPlay.streamUrl, savedPlay?.streamUrl)
        assertEquals(TvPlaybackKind.External, savedPlay?.kind)
        assertTrue(savedPlay?.external?.saved == true)
        assertEquals("relay", savedPlay?.external?.savedTarget)

        // Starting a new playback session (even with identical kind and streamUrl) gets a distinct monotonic sessionId
        val secondPlay = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "The Matrix",
            streamUrl = "http://127.0.0.1:8174/v1/external/stream/tok-ext-1",
            external = extSession,
        )
        assertNotEquals(firstPlay.sessionId, secondPlay.sessionId)
        assertTrue(secondPlay.sessionId > firstPlay.sessionId)
    }

    @Test
    fun standaloneNetworkSettingsNeverReopenChannelsV2AndEmitTruthfulRestartNotice() {
        val base = Settings()
        assertFalse(TvStateLogic.hasTvAccount(base, hasLinkedStorage = false))
        assertTrue(TvStateLogic.hasTvAccount(base, hasLinkedStorage = true))
        assertTrue(TvStateLogic.hasTvAccount(base.copy(tracker = "a".repeat(64)), hasLinkedStorage = false))

        // 1. Standalone cache-only change: live cache update, no reopen, no restart notice
        val standaloneCache = base.copy(cacheMaxGb = 25)
        val cachePlan = TvStateLogic.planNetworkSettingsUpdate(base, standaloneCache, hasLinkedStorage = false)
        assertFalse(cachePlan.hasAccount)
        assertFalse(cachePlan.shouldReopenNode)
        assertTrue(cachePlan.shouldUpdateCacheMax)
        assertFalse(cachePlan.shouldUpdateMetaToggles)
        assertFalse(cachePlan.shouldSyncAccountPrefs)
        assertFalse(TvStateLogic.standaloneRestartRequiredForSettings(base, standaloneCache, p2pMetaAppliedLive = false))
        assertEquals(
            "Network & storage settings applied.",
            TvStateLogic.networkApplyNotice(false, false, base, standaloneCache, p2pMetaAppliedLive = false),
        )

        // 2. Standalone P2P-only metadata toggle: no reopen, updates live via /v1/meta/sources
        val standaloneP2pMeta = base.copy(p2pOnlyMetadata = !base.p2pOnlyMetadata)
        val metaPlan = TvStateLogic.planNetworkSettingsUpdate(base, standaloneP2pMeta, hasLinkedStorage = false)
        assertFalse(metaPlan.hasAccount)
        assertFalse(metaPlan.shouldReopenNode)
        assertTrue(metaPlan.shouldUpdateMetaToggles)
        assertFalse(metaPlan.shouldSyncAccountPrefs)
        assertFalse(TvStateLogic.standaloneRestartRequiredForSettings(base, standaloneP2pMeta, p2pMetaAppliedLive = true))
        assertEquals(
            "Network & storage settings applied.",
            TvStateLogic.networkApplyNotice(false, false, base, standaloneP2pMeta, p2pMetaAppliedLive = true),
        )
        // If live /v1/meta/sources failed, restart notice is surfaced truthfully
        assertTrue(TvStateLogic.standaloneRestartRequiredForSettings(base, standaloneP2pMeta, p2pMetaAppliedLive = false))
        assertTrue(
            TvStateLogic.networkApplyNotice(false, false, base, standaloneP2pMeta, p2pMetaAppliedLive = false)
                .contains("restart", ignoreCase = true),
        )

        // 3. Standalone LAN / privateRouting change: NEVER triggers startNodeAndReceiver/channels-v2 split; emits restart notice
        val standaloneTransport = base.copy(
            lanDiscovery = !base.lanDiscovery,
            privateRouting = !base.privateRouting,
            p2pOnlyMetadata = !base.p2pOnlyMetadata,
            cacheMaxGb = 20,
        )
        val transportPlan = TvStateLogic.planNetworkSettingsUpdate(base, standaloneTransport, hasLinkedStorage = false)
        assertFalse(transportPlan.hasAccount)
        assertFalse(transportPlan.shouldReopenNode)
        assertTrue(transportPlan.shouldUpdateCacheMax)
        assertTrue(transportPlan.shouldUpdateMetaToggles)
        assertFalse(transportPlan.shouldSyncAccountPrefs)
        assertTrue(TvStateLogic.standaloneRestartRequiredForSettings(base, standaloneTransport, p2pMetaAppliedLive = true))
        val restartMsg = TvStateLogic.networkApplyNotice(false, false, base, standaloneTransport, p2pMetaAppliedLive = true)
        assertTrue(restartMsg.contains("restart", ignoreCase = true))
        assertTrue(restartMsg.contains("metadata mode updated", ignoreCase = true))

        // 4. Account mode (linked storage or sources): cache-only skips reopen, non-cache triggers reopen + sync
        val accountCachePlan = TvStateLogic.planNetworkSettingsUpdate(base, standaloneCache, hasLinkedStorage = true)
        assertTrue(accountCachePlan.hasAccount)
        assertFalse(accountCachePlan.shouldReopenNode)
        assertTrue(accountCachePlan.shouldUpdateCacheMax)

        val accountBase = base.copy(tracker = "b".repeat(64))
        val accountTransport = accountBase.copy(privateRouting = !accountBase.privateRouting)
        val accountReopenPlan = TvStateLogic.planNetworkSettingsUpdate(accountBase, accountTransport, hasLinkedStorage = false)
        assertTrue(accountReopenPlan.hasAccount)
        assertTrue(accountReopenPlan.shouldReopenNode)
        assertFalse(accountReopenPlan.shouldUpdateCacheMax)
        assertTrue(accountReopenPlan.shouldSyncAccountPrefs)
        assertEquals(
            "Network & storage settings applied.",
            TvStateLogic.networkApplyNotice(true, false, accountBase, accountTransport, p2pMetaAppliedLive = false),
        )
        assertTrue(
            TvStateLogic.networkApplyNotice(true, true, accountBase, accountTransport, p2pMetaAppliedLive = false)
                .contains("unlock Vault", ignoreCase = true),
        )
    }

    @Test
    fun titleDetailBackStackSupportsSimilarTitleHopAndReturnsToPriorTitle() {
        var nav = TvStateLogic.selectTab(TvNavState(), TvTab.Discover)
        val titleA = TvRoute.TitleDetail(imdbId = "tt1160419", type = "movie", fallbackTitle = "Dune")
        val titleB = TvRoute.TitleDetail(imdbId = "tt2543164", type = "movie", fallbackTitle = "Arrival")

        nav = TvStateLogic.pushRoute(nav, titleA)
        assertEquals(titleA, nav.currentRoute)
        assertEquals(2, nav.backStack.size)

        nav = TvStateLogic.pushRoute(nav, titleB)
        assertEquals(titleB, nav.currentRoute)
        assertEquals(3, nav.backStack.size)

        val backToA = TvStateLogic.navigateBack(nav)
        assertEquals(titleA, backToA?.currentRoute)
        assertEquals(TvTab.Discover, backToA?.activeTab)
        assertEquals(2, backToA?.backStack?.size)

        val backToMain = TvStateLogic.navigateBack(backToA ?: nav)
        assertEquals(TvRoute.Main, backToMain?.currentRoute)
        assertEquals(TvTab.Discover, backToMain?.activeTab)
    }
}
