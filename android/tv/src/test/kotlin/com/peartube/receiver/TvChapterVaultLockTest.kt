package com.peartube.receiver

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.VaultStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvChapterVaultLockTest {

    @Test
    fun recordChapterFurthestIsIgnoredWhileVaultIsLocked() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val plainFile = File(ctx.noBackupFilesDir, "cast/chapter-furthest.json")
        plainFile.delete()

        val model = TvModel(ctx, ReceiverWorker(ctx))
        model.setVaultStatusForTest(VaultStatus(configured = true, locked = false))
        model.drainChapterFurthestIoForTest()

        // Positive control: recording works while unlocked.
        model.recordChapterFurthest("lib:public-title", 45_000L)
        assertEquals(mapOf("lib:public-title" to 45_000L), model.chapterFurthest.value)

        // Lock the vault: existing in-memory marks clear and lock finishes on diskIo.
        model.setVaultStatusForTest(VaultStatus(configured = true, locked = true))
        model.drainChapterFurthestIoForTest()
        assertEquals(emptyMap<String, Long>(), model.chapterFurthest.value)

        // Playback ticks after lock must not write plaintext marks to memory, the store, or disk.
        model.recordChapterFurthest("lib:public-title", 180_000L)
        model.recordChapterFurthest("ext:https://youtube.com/watch?v=locked", 90_000L)
        model.persistChapterFurthest()
        model.drainChapterFurthestIoForTest()

        assertEquals("no watched marks in memory while vault is locked", emptyMap<String, Long>(), model.chapterFurthest.value)
        assertFalse("no plaintext chapter-furthest.json created while locked", plainFile.exists())
        assertEquals(
            "no pending marks queued in SealedFurthestStore while locked",
            emptyMap<String, Long>(),
            model.chapterFurthestStoreForTest().load(emptyMap()),
        )

        // Unlock again: recording resumes normally.
        model.setVaultStatusForTest(VaultStatus(configured = true, locked = false))
        model.drainChapterFurthestIoForTest()
        model.recordChapterFurthest("lib:after-unlock", 60_000L)
        assertEquals(60_000L, model.chapterFurthest.value["lib:after-unlock"])
    }
}
