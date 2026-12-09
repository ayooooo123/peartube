package com.peartube.app

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ChaosResilienceTest {

    @Test
    fun coalescingStateWriterNeverOverlapsWritesAndPersistsLatest() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val activeWriters = AtomicInteger(0)
        val maxConcurrent = AtomicInteger(0)
        val lastWritten = AtomicInteger(-1)
        val writeCount = AtomicInteger(0)
        val writer = CoalescingStateWriter<Int>(scope) { snapshot ->
            val now = activeWriters.incrementAndGet()
            maxConcurrent.accumulateAndGet(now, ::maxOf)
            Thread.sleep(2)
            lastWritten.set(snapshot)
            writeCount.incrementAndGet()
            activeWriters.decrementAndGet()
        }

        val threads = 8
        val perThread = 25
        val start = CountDownLatch(1)
        val done = CountDownLatch(threads)
        val pool = Executors.newFixedThreadPool(threads)
        try {
            for (t in 0 until threads) {
                pool.submit {
                    start.await()
                    for (i in 0 until perThread) {
                        writer.submit(t * perThread + i)
                    }
                    done.countDown()
                }
            }
            start.countDown()
            assertTrue("all submitters completed", done.await(10, TimeUnit.SECONDS))
            // Submit one deterministic sentinel snapshot after the concurrent storm.
            val finalSentinel = 999_999
            writer.submit(finalSentinel)

            val deadline = System.currentTimeMillis() + 5_000L
            while (lastWritten.get() != finalSentinel && System.currentTimeMillis() < deadline) {
                Thread.sleep(10)
            }
            assertEquals("writers must never overlap on AtomicFile", 1, maxConcurrent.get())
            assertEquals("latest snapshot must win", finalSentinel, lastWritten.get())
            assertTrue("rapid writes should coalesce", writeCount.get() < threads * perThread)
        } finally {
            pool.shutdownNow()
            scope.cancel()
        }
    }

    @Test
    fun discoveryHttpPoolIsBoundedToAvoidThreadStorms() {
        assertTrue(
            "ExternalDiscoveryApi.MAX_HTTP_THREADS=${ExternalDiscoveryApi.MAX_HTTP_THREADS} should stay <= 16",
            ExternalDiscoveryApi.MAX_HTTP_THREADS in 4..16,
        )
    }

    @Test
    fun externalVideoHeroFallbackCandidatesPreferLoopbackThenDurableYouTubeThumb() {
        val candidates = resolveDiscoverThumbCandidates(
            apiUrl = "http://127.0.0.1:41234",
            rawThumb = "/v1/discover/thumb/abc123",
            webpageUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            source = "youtube",
            failClosed = false,
        )
        assertEquals(
            listOf(
                "http://127.0.0.1:41234/v1/discover/thumb/abc123",
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
            ),
            candidates,
        )

        val failClosedCandidates = resolveDiscoverThumbCandidates(
            apiUrl = "http://127.0.0.1:41234",
            rawThumb = "/v1/discover/thumb/abc123",
            webpageUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            source = "youtube",
            failClosed = true,
        )
        assertEquals(
            listOf("http://127.0.0.1:41234/v1/discover/thumb/abc123"),
            failClosedCandidates,
        )
    }

    @Test
    fun cinemaHeroImageCandidatesFallBackFromBackdropToPoster() {
        val candidates = resolveCinemaHeroImageCandidates(
            imdbId = "tt2709692",
            explicitBackdrop = "",
            explicitPoster = "https://images.metahub.space/poster/medium/tt2709692/img",
        )
        assertEquals(
            listOf(
                "https://images.metahub.space/background/large/tt2709692/img",
                "https://images.metahub.space/background/medium/tt2709692/img",
                "https://images.metahub.space/poster/medium/tt2709692/img",
            ),
            candidates,
        )

        val explicitFirst = resolveCinemaHeroImageCandidates(
            imdbId = "tt2709692",
            explicitBackdrop = "https://example.com/backdrop.jpg",
            explicitPoster = "https://example.com/poster.jpg",
        )
        assertEquals("https://example.com/backdrop.jpg", explicitFirst.first())
        assertTrue(explicitFirst.contains("https://example.com/poster.jpg"))
        assertEquals(explicitFirst.size, explicitFirst.distinct().size)
    }
}
