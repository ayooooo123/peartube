package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Test

class DeviceNoteTest {
    private fun note(role: String, self: Boolean, named: Boolean) =
        WriterInfo(key = "ab12cd34", role = role, selfDevice = self).note(named)

    @Test
    fun aDeviceListNamesNoRoleAndMarksLimitedRecords() {
        assertEquals("", note("owner", self = true, named = false))
        assertEquals("This device", note("owner", self = true, named = true))
        assertEquals("", note("owner", self = false, named = true))
        assertEquals("Limited access", note("mod", self = false, named = true))
        assertEquals("This device · Limited access", note("writer", self = true, named = true))
    }
}
