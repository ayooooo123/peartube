package com.peartube.app
import com.peartube.app.ui.describeTrackAudio

import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackSourceLinkTest {
    private fun mkEntry(
        key: String = "k1",
        id: String = "id1",
        title: String = "Song",
        streamUrl: String = "",
        magnetUrl: String = "",
        downloadUrl: String = "",
        source: String = "",
        sourceKind: String = "",
    ): Entry = Entry(
        key = key,
        id = id,
        title = title,
        size = 0L,
        sha256 = "",
        local = false,
        streamUrl = streamUrl,
        magnetUrl = magnetUrl,
        downloadUrl = downloadUrl,
        source = source,
        sourceKind = sourceKind,
    )

    private fun baseTrack(
        entry: Entry = mkEntry(),
        externalStreamSource: String? = null,
        externalSaveUrl: String? = null,
        externalVideoId: String = "",
    ): TrackItem = TrackItem(
        entry = entry,
        title = "Song",
        artist = "Artist",
        album = "Album",
        albumKey = "alb",
        hue = 0,
        seed = 1L,
        externalStreamSource = externalStreamSource,
        externalSaveUrl = externalSaveUrl,
        externalVideoId = externalVideoId,
    )

    @Test
    fun resolvesExternalSaveUrlFirst() {
        val t = baseTrack(
            entry = mkEntry(key = "k1", id = "ext:ytm:dQw4w9WgXcQ", streamUrl = "https://cdn.example/a.mp3"),
            externalStreamSource = "SoundCloud",
            externalSaveUrl = "https://soundcloud.com/artist/song",
            externalVideoId = "dQw4w9WgXcQ",
        )
        assertEquals("https://soundcloud.com/artist/song", t.copyableSourceLink())
        assertTrue(TrackItem.isOpenableSourceLink(t.copyableSourceLink()))
    }

    @Test
    fun resolvesEntryIdOriginsWhenFieldsEmpty() {
        val yt = baseTrack(entry = mkEntry(key = "k1", id = "yt:dQw4w9WgXcQ", streamUrl = "http://127.0.0.1:4321/blob"))
        assertEquals("https://www.youtube.com/watch?v=dQw4w9WgXcQ", yt.copyableSourceLink())

        val radio = baseTrack(entry = mkEntry(key = "k2", id = "ext:global-radio:dQw4w9WgXcQ"))
        assertEquals("https://www.youtube.com/watch?v=dQw4w9WgXcQ", radio.copyableSourceLink())

        val sc = baseTrack(entry = mkEntry(key = "k3", id = "sc:https://soundcloud.com/a/b"))
        assertEquals("https://soundcloud.com/a/b", sc.copyableSourceLink())
    }

    @Test
    fun resolvesDownloadUrlAndFiltersLoopbackStreamUrls() {
        val localOnly = baseTrack(entry = mkEntry(key = "k1", id = "local1", streamUrl = "http://127.0.0.1:8080/blob"))
        assertNull(localOnly.copyableSourceLink())

        val withDownload = baseTrack(
            entry = mkEntry(
                key = "k2",
                id = "local2",
                streamUrl = "http://127.0.0.1:8080/blob",
                downloadUrl = "https://bandcamp.com/track/example",
            ),
        )
        assertEquals("https://bandcamp.com/track/example", withDownload.copyableSourceLink())
        assertTrue(TrackItem.isOpenableSourceLink(withDownload.copyableSourceLink()))
    }

    @Test
    fun resolvesPeartubeChannelSourceForP2PTracks() {
        val hexKey = "a".repeat(64)
        val p2p = baseTrack(
            entry = mkEntry(
                key = "k1",
                id = "track-1",
                streamUrl = "http://127.0.0.1:8080/blob",
                source = hexKey,
                sourceKind = "channel",
            ),
        )
        assertEquals("peartube://channel/$hexKey", p2p.copyableSourceLink())
        assertFalse(TrackItem.isOpenableSourceLink(p2p.copyableSourceLink()))
    }

    @Test
    fun trackItemJsonRoundTripPreservesDownloadUrlAndSource() {
        val original = baseTrack(
            entry = mkEntry(
                key = "k1",
                id = "t1",
                downloadUrl = "https://audius.co/artist/song",
                source = "b".repeat(64),
            ),
        )
        val restored = TrackItem.fromJson(original.toJson())
        assertEquals("https://audius.co/artist/song", restored.entry.downloadUrl)
        assertEquals("https://audius.co/artist/song", restored.copyableSourceLink())
    }

    @Test
    fun audioStreamCachePersistsAndPrunesSourceMetaSidecar() {
        val dir = Files.createTempDirectory("pt-audio-src-test").toFile()
        try {
            val cache = AudioStreamCache(dir, maxBytes = 100L, maxTrackBytes = 80L)
            val key1 = "sig_track_one"
            val key2 = "sig_track_two"
            assertNotNull(cache.putBytes(key1, ByteArray(60) { 1 }))
            cache.saveSourceMeta(key1, watchUrl = "https://soundcloud.com/a/one", source = "soundcloud", videoId = "")
            val loaded = cache.getSourceMeta(key1)
            assertNotNull(loaded)
            assertEquals("https://soundcloud.com/a/one", loaded!!.watchUrl)
            assertEquals("soundcloud", loaded.source)

            Thread.sleep(20L)
            assertNotNull(cache.putBytes(key2, ByteArray(60) { 2 }))
            cache.saveSourceMeta(key2, watchUrl = "https://odysee.com/a:1", source = "odysee", videoId = "")
            assertNull(cache.getCachedFile(key1))
            assertNull(cache.getSourceMeta(key1))
            assertEquals("https://odysee.com/a:1", cache.getSourceMeta(key2)?.watchUrl)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun describeTrackAudioUsesActualExternalProviderLabel() {
        val entry = mkEntry(streamUrl = "https://cdn.example/stream.mp3")
        assertEquals(
            "Streaming (Bandcamp)",
            describeTrackAudio(entry, isExternalStream = true, externalStreamSource = "Bandcamp").sourceLabel,
        )
        assertEquals(
            "Streaming (SoundCloud)",
            describeTrackAudio(entry, isExternalStream = true, externalStreamSource = "SoundCloud").sourceLabel,
        )
        assertEquals(
            "Streaming",
            describeTrackAudio(entry, isExternalStream = true, externalStreamSource = "Streaming").sourceLabel,
        )
        assertEquals(
            "Streaming",
            describeTrackAudio(entry, isExternalStream = true, externalStreamSource = null).sourceLabel,
        )
    }
}
