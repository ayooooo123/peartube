package com.peartube.shared

import org.junit.Assert.assertEquals
import org.junit.Test

class ClearCacheTextTest {
    @Test fun itNamesOnlyTheBytesTheDiskGotBack() {
        assertEquals("Cleared the cache. Freed 2.0 MB.", clearCacheText(cleared = 9L shl 20, reclaimed = 2L shl 20))
        assertEquals("Cleared the cache. No space was freed yet.", clearCacheText(cleared = 9L shl 20, reclaimed = 0L))
        assertEquals("Nothing to clear. No space was freed.", clearCacheText(cleared = 0L, reclaimed = 0L))
    }
}
