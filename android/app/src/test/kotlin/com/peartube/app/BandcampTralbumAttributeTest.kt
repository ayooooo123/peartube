package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The Rust engine (peartube-native `parse_bandcamp_tralbum_stream`) and `spec/audio-match.js` hand the raw
 * `data-tralbum` attribute to a strict JSON parser, so padding such as U+00A0 makes the page unreadable.
 * Android must not trim the padding away before it parses the attribute.
 */
class BandcampTralbumAttributeTest {
    private fun pick(attribute: String): String? {
        val escaped = attribute.replace("\"", "&quot;")
        return ExternalDiscoveryApi.parseBandcampTralbumStream(
            pageHtml = """<html><script data-tralbum="$escaped"></script></html>""",
            targetArtist = "Boards of Canada",
            targetTitle = "Roygbiv",
            expectedDurationSec = 151,
        )?.streamUrl
    }

    @Test
    fun rawAttributeGivesTheStream() {
        assertEquals("https://t4.bcbits.com/stream/roygbiv", pick(TRALBUM))
    }

    @Test
    fun noBreakSpacePaddingIsNotJson() {
        assertNull(pick("\u00A0$TRALBUM\u00A0"))
    }
}

private const val TRALBUM =
    """{"artist":"Boards of Canada","trackinfo":[{"title":"Roygbiv","duration":151.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/roygbiv"}}]}"""
