package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class PinTransferPolicyTest {
    private fun pin(title: String, held: Long, size: Long) =
        PinnedItem(key = "key-$title", id = title, title = title, size = size, localBytes = held, at = 1L)

    @Test
    fun aPinStillDownloadingKeepsTheTransferNotificationUp() {
        val payload = TransferService.payload(emptyList(), emptyMap(), listOf(pin("Album", held = 25, size = 100)))

        assertNotNull(payload)
        assertEquals("Album", payload!!.title)
        assertEquals(25, payload.progress)
    }

    @Test
    fun pinsAndFileExportsShareOneNotification() {
        val payload = TransferService.payload(
            jobs = emptyList(),
            localDownloads = mapOf("export" to DownloadProgress(bytes = 50, total = 100)),
            pins = listOf(pin("Album", held = 0, size = 100)),
        )

        assertEquals("Downloading 2 files to this device", payload?.title)
        assertEquals(25, payload?.progress)
    }

    @Test
    fun heldOrUnsizedPinsLetTheTransferServiceStop() {
        val pins = listOf(pin("Done", held = 100, size = 100), pin("Unknown", held = 0, size = 0))

        assertNull(TransferService.payload(emptyList(), emptyMap(), pins))
    }
}
