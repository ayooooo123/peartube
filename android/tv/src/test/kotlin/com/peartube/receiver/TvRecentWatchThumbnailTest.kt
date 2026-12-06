package com.peartube.receiver

import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TvRecentWatchThumbnailTest {

    @After
    fun tearDown() {
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = null, failClosed = false)
    }

    @Test
    fun loopbackRebaseHandlesVirtualIpcOriginInBothDirections() {
        val token = "0123456789abcdef0123"
        assertEquals(
            "http://peartube.ipc/v1/discover/thumb/$token",
            TvImageCache.resolveLoopbackImageUrl(
                rawUrl = "http://127.0.0.1:41234/v1/discover/thumb/$token",
                apiUrl = "http://peartube.ipc",
            ),
        )
        assertEquals(
            "http://127.0.0.1:52999/v1/discover/thumb/$token",
            TvImageCache.resolveLoopbackImageUrl(
                rawUrl = "http://peartube.ipc/v1/discover/thumb/$token",
                apiUrl = "http://127.0.0.1:52999",
            ),
        )
    }

    @Test
    fun youtubeExternalVideoProvidesAllowlistedFallbackWhenNotFailClosedAndBlocksWhenFailClosed() {
        val token = "0123456789abcdef0123"
        val ytItem = TvRecentWatchItem(
            id = "ext:https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            kind = "external_video",
            title = "Demo Video",
            mediaType = "video",
            externalUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42",
            source = "youtube",
            thumbnailUrl = "http://127.0.0.1:41234/v1/discover/thumb/$token",
        )

        val (primary, fallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = ytItem,
            apiUrl = "http://peartube.ipc",
            failClosed = false,
        )
        assertEquals("http://peartube.ipc/v1/discover/thumb/$token", primary)
        assertEquals("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", fallback)
        assertTrue(ExternalImageCache.isAllowedUrl(fallback))

        // Short links, shorts, and live URLs resolve the same canonical YouTube thumbnail fallback.
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            TvImageCache.youtubeThumbnailFallbackUrl("https://youtu.be/dQw4w9WgXcQ?si=abc"),
        )
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            TvImageCache.youtubeThumbnailFallbackUrl("https://www.youtube.com/shorts/dQw4w9WgXcQ"),
        )
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            TvImageCache.youtubeThumbnailFallbackUrl("https://www.youtube.com/live/dQw4w9WgXcQ"),
        )
        assertEquals("", TvImageCache.youtubeThumbnailFallbackUrl("https://rumble.com/v12345-example.html"))

        // Fail-closed privacy mode keeps the local IPC route only and never emits a clearnet URL.
        val (fcPrimary, fcFallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = ytItem,
            apiUrl = "http://peartube.ipc",
            failClosed = true,
        )
        assertEquals("http://peartube.ipc/v1/discover/thumb/$token", fcPrimary)
        assertEquals("", fcFallback)

        // A persisted clearnet thumbnail URL is dropped in fail-closed mode.
        val clearnetThumbItem = ytItem.copy(thumbnailUrl = "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg")
        assertEquals(
            "" to "",
            TvImageCache.resolveRecentWatchImageUrls(
                item = clearnetThumbItem,
                apiUrl = "http://peartube.ipc",
                failClosed = true,
            ),
        )
    }

    @Test
    fun catalogRecentWatchResolvesBackdropWithPosterFallbackAndConvertsLegacyArtHashUrls() {
        val hash = "a".repeat(64)
        val ipc = "http://peartube.ipc"
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = ipc, failClosed = false)

        // Catalog item without explicit backdropUrl: primary backdrop + poster fallback.
        val catalogItem = TvRecentWatchItem(
            id = "cat:tt0133093",
            kind = "catalog",
            title = "The Matrix",
            imdbId = "tt0133093",
            mediaType = "movie",
        )
        val (primary, fallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = catalogItem,
            apiUrl = ipc,
            failClosed = false,
        )
        assertEquals("https://images.metahub.space/background/large/tt0133093/img", primary)
        assertEquals("$ipc/v1/poster/tt0133093", fallback)

        // Legacy persisted /v1/art/<hash> backdrop upgrades to /v1/backdrop/<tt>?hash=<hash> with poster fallback.
        val legacyHashItem = catalogItem.copy(
            backdropUrl = "http://127.0.0.1:41234/v1/art/$hash",
        )
        val (hashPrimary, hashFallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = legacyHashItem,
            apiUrl = ipc,
            failClosed = false,
        )
        assertEquals("$ipc/v1/backdrop/tt0133093?hash=$hash", hashPrimary)
        assertEquals("$ipc/v1/poster/tt0133093", hashFallback)

        // Legacy persisted /v1/art/<hash> in thumbnailUrl also upgrades to title art route and keeps fallback.
        val legacyThumbItem = catalogItem.copy(
            thumbnailUrl = "http://127.0.0.1:41234/v1/art/$hash",
        )
        val (thumbPrimary, thumbFallback) = TvImageCache.resolveRecentWatchImageUrls(
            item = legacyThumbItem,
            apiUrl = ipc,
            failClosed = false,
        )
        assertEquals("$ipc/v1/backdrop/tt0133093?hash=$hash", thumbPrimary)
        assertEquals("https://images.metahub.space/background/large/tt0133093/img", thumbFallback)

        // Hero backdrop helper preserves poster fallback for catalog titles and YT fallback for external videos.
        val (heroBackdrop, heroFallback) = TvImageCache.resolveRecentWatchBackdropUrls(
            item = catalogItem,
            apiUrl = ipc,
            failClosed = false,
        )
        assertEquals("https://images.metahub.space/background/large/tt0133093/img", heroBackdrop)
        assertEquals("$ipc/v1/poster/tt0133093", heroFallback)
    }
}
