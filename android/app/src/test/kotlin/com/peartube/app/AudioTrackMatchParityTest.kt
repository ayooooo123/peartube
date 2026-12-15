package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Holds [TrackMatchVerifier] and the Bandcamp tralbum picker to the verdicts of the Rust engine
 * (peartube-native `src/discover_audio.rs`) on shared cases. The cases live in this file, so a
 * port or a CI proof run on another tree carries them with the test.
 */
class AudioTrackMatchParityTest {
    private val cases = JSONObject(CASES)

    private fun JSONObject.each(section: String): List<JSONObject> {
        val arr: JSONArray = getJSONArray(section)
        return (0 until arr.length()).map { arr.getJSONObject(it) }
    }

    private fun assertNoMismatches(section: String, mismatches: List<String>) {
        assertEquals("$section cases that disagree with the engine", emptyList<String>(), mismatches)
    }

    @Test
    fun trackMatchVerdictsMatchTheEngine() {
        val mismatches = cases.each("match").mapNotNull { c ->
            val got = TrackMatchVerifier.isStrongMatch(
                targetArtist = c.getString("targetArtist"),
                targetTitle = c.getString("targetTitle"),
                candArtist = c.getString("candArtist"),
                candTitle = c.getString("candTitle"),
                candDurationSec = c.getInt("candDurationSec"),
                expectedDurationSec = c.getInt("expectedDurationSec"),
                strictArtistField = c.getBoolean("strictArtistField"),
            )
            c.getString("name").takeIf { got != c.getBoolean("match") }
        }
        assertNoMismatches("match", mismatches)
    }

    @Test
    fun bandcampTralbumPicksMatchTheEngine() {
        val mismatches = cases.each("tralbum").mapNotNull { c ->
            val escaped = c.getJSONObject("tralbum").toString().replace("&", "&amp;").replace("\"", "&quot;")
            val got = ExternalDiscoveryApi.parseBandcampTralbumStream(
                pageHtml = """<html><script data-tralbum="$escaped"></script></html>""",
                targetArtist = c.getString("targetArtist"),
                targetTitle = c.getString("targetTitle"),
                expectedDurationSec = c.getInt("expectedDurationSec"),
            )?.streamUrl
            val want = c.opt("streamUrl") as? String
            c.getString("name").takeIf { got != want }
        }
        assertNoMismatches("tralbum", mismatches)
    }

    /**
     * The engine re-checks the title, author (or uploader) and duration that `ubit` read from a page.
     * Android has no ubit step, so these cases hold the verifier to the same verdicts on that metadata.
     */
    @Test
    fun postUbitVerdictsMatchTheEngine() {
        val mismatches = cases.each("ubit").mapNotNull { c ->
            val info = c.getJSONObject("info")
            val author = (info.opt("author") as? String)?.trim().orEmpty()
                .ifEmpty { (info.opt("uploader") as? String)?.trim().orEmpty() }
            val got = TrackMatchVerifier.isStrongMatch(
                targetArtist = c.getString("targetArtist"),
                targetTitle = c.getString("targetTitle"),
                candArtist = author,
                candTitle = (info.opt("title") as? String)?.trim().orEmpty(),
                candDurationSec = info.optDouble("duration", 0.0).toInt().coerceAtLeast(0),
                expectedDurationSec = c.getInt("expectedDurationSec"),
                strictArtistField = c.getBoolean("strictArtistField"),
            )
            c.getString("name").takeIf { got != c.getBoolean("match") }
        }
        assertNoMismatches("ubit", mismatches)
    }
}

/**
 * One case per line. Each verdict is what peartube-native `origin/main` (5b99f25e6) returns from
 * `is_strong_track_match_strict`, `parse_bandcamp_tralbum_stream` and `ubit_info_matches`.
 */
private const val CASES = """
{
"match":[
{"name":"short title with extra words","targetArtist":"Edward Sharpe","targetTitle":"Home","candArtist":"Edward Sharpe","candTitle":"Take Me Home Tonight","candDurationSec":220,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"one-word substitution","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Night","candDurationSec":220,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"part II added","targetArtist":"Mike Linden","targetTitle":"Paper Planes","candArtist":"Mike Linden","candTitle":"Paper Planes II: 1903","candDurationSec":349,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"part I vs part II","targetArtist":"Mike Linden","targetTitle":"Paper Planes I: Kites","candArtist":"Mike Linden","candTitle":"Paper Planes II: 1903","candDurationSec":349,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"part II vs part I","targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","candArtist":"Mike Linden","candTitle":"Paper Planes I: Kites","candDurationSec":240,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"exact part II","targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","candArtist":"Mike Linden","candTitle":"Paper Planes II: 1903","candDurationSec":349,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"contraction is not part I","targetArtist":"Jason Mraz","targetTitle":"I'm Yours","candArtist":"Jason Mraz","candTitle":"Im Yours","candDurationSec":242,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"artist words cannot fill the title","targetArtist":"System of a Down","targetTitle":"System","candArtist":"System of a Down","candTitle":"Toxicity","candDurationSec":219,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"unrequested variant Chop Suey (Acoustic)","targetArtist":"System of a Down","targetTitle":"Chop Suey!","candArtist":"System of a Down","candTitle":"Chop Suey (Acoustic)","candDurationSec":210,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"unrequested variant Chop Suey (Live at Reading)","targetArtist":"System of a Down","targetTitle":"Chop Suey!","candArtist":"System of a Down","candTitle":"Chop Suey (Live at Reading)","candDurationSec":210,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"unrequested variant Chop Suey (Cover)","targetArtist":"System of a Down","targetTitle":"Chop Suey!","candArtist":"System of a Down","candTitle":"Chop Suey (Cover)","candDurationSec":210,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"unrequested variant Chop Suey (Demo)","targetArtist":"System of a Down","targetTitle":"Chop Suey!","candArtist":"System of a Down","candTitle":"Chop Suey (Demo)","candDurationSec":210,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"unrequested variant Chop Suey (8-Bit Lullaby)","targetArtist":"System of a Down","targetTitle":"Chop Suey!","candArtist":"System of a Down","candTitle":"Chop Suey (8-Bit Lullaby)","candDurationSec":210,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"tribute band","targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","candArtist":"Mike Linden Tribute Band","candTitle":"Paper Planes II: 1903","candDurationSec":349,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"other band sharing one word","targetArtist":"Tool","targetTitle":"Schism","candArtist":"Tool Shed","candTitle":"Schism","candDurationSec":406,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"bracket subtitle is part of the title","targetArtist":"Mike Linden","targetTitle":"Hold On (After Hours)","candArtist":"Mike Linden","candTitle":"Hold On","candDurationSec":240,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"primary artist keeps 'and' names","targetArtist":"Florence and the Machine","targetTitle":"Dog Days Are Over","candArtist":"Florence + The Machine","candTitle":"Dog Days Are Over","candDurationSec":252,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"missing target artist","targetArtist":"","targetTitle":"Paper Planes II: 1903","candArtist":"Mike Linden","candTitle":"Paper Planes II: 1903","candDurationSec":349,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"too short for expected duration","targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","candArtist":"Mike Linden","candTitle":"Paper Planes II: 1903","candDurationSec":110,"expectedDurationSec":349,"strictArtistField":true,"match":false},
{"name":"max duration rounds 304.5 up","targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","candArtist":"Mike Linden","candTitle":"Paper Planes II: 1903","candDurationSec":305,"expectedDurationSec":210,"strictArtistField":true,"match":true},
{"name":"min duration rounds 58.5 up","targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","candArtist":"Mike Linden","candTitle":"Paper Planes II: 1903","candDurationSec":58,"expectedDurationSec":90,"strictArtistField":true,"match":false},
{"name":"non-strict artist in uploader title","targetArtist":"System of a Down","targetTitle":"Chop Suey!","candArtist":"Patrick Drummer","candTitle":"System of a down - Chop Suey","candDurationSec":212,"expectedDurationSec":0,"strictArtistField":false,"match":true},
{"name":"non-strict no uploader","targetArtist":"System of a Down","targetTitle":"Chop Suey!","candArtist":"","candTitle":"System of a Down Chop Suey (HD Rip)","candDurationSec":210,"expectedDurationSec":0,"strictArtistField":false,"match":true},
{"name":"non-strict drum solo","targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","candArtist":"JPBouvet","candTitle":"JP Bouvet - 7/8 Drum Solo from Mike Linden's \"Bubble & Squeak\"","candDurationSec":180,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"non-strict same-title impostor","targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","candArtist":"M.I.A.","candTitle":"M.I.A. - Paper Planes (Official Video)","candDurationSec":205,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"non-strict third-party remix","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Sury Have Dubz","candTitle":"Daft Punk - One More Time (Sury Have Dubz Remix)","candDurationSec":332,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (Romanthony Remix)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Romanthony Remix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (Romanthony Remix)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Romanthony Remix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time - Remix","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time - Remix","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time - Remix","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time - Remix","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (Remixed)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Remixed)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (Remixed)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Remixed)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (Rmx)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Rmx)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (Rmx)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Rmx)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (Rework)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Rework)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (Rework)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Rework)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (Reworked)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Reworked)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (Reworked)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Reworked)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (Re-Edit)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Re-Edit)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (Re-Edit)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Re-Edit)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (Bootleg)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Bootleg)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (Bootleg)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Bootleg)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (VIP Mix)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (VIP Mix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (VIP Mix)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (VIP Mix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"unrequested remix One More Time (Dub Mix)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Dub Mix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-strict unrequested remix One More Time (Dub Mix)","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time (Dub Mix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":false,"match":false},
{"name":"original","targetArtist":"Daft Punk","targetTitle":"One More Time","candArtist":"Daft Punk","candTitle":"One More Time","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"requested remix","targetArtist":"Daft Punk","targetTitle":"One More Time (Romanthony Remix)","candArtist":"Daft Punk","candTitle":"One More Time (Romanthony Remix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"requested remix vs original","targetArtist":"Daft Punk","targetTitle":"One More Time (Romanthony Remix)","candArtist":"Daft Punk","candTitle":"One More Time","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"requested remix vs other remix","targetArtist":"Daft Punk","targetTitle":"One More Time (Romanthony Remix)","candArtist":"Daft Punk","candTitle":"One More Time (Tiesto Remix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"requested official remix","targetArtist":"Daft Punk","targetTitle":"One More Time (Official Remix)","candArtist":"Daft Punk","candTitle":"One More Time (Official Remix)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"requested official remix vs original","targetArtist":"Daft Punk","targetTitle":"One More Time (Official Remix)","candArtist":"Daft Punk","candTitle":"One More Time","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"requested remix with feat","targetArtist":"Daft Punk","targetTitle":"One More Time (Romanthony Remix feat. DJ Falcon)","candArtist":"Daft Punk","candTitle":"One More Time (Romanthony Remix feat. DJ Falcon)","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"requested remix with feat vs original","targetArtist":"Daft Punk","targetTitle":"One More Time (Romanthony Remix feat. DJ Falcon)","candArtist":"Daft Punk","candTitle":"One More Time","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-Latin artist same name","targetArtist":"坂本龍一","targetTitle":"Merry Christmas Mr Lawrence","candArtist":"坂本龍一","candTitle":"Merry Christmas Mr Lawrence","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"non-Latin artist other name","targetArtist":"坂本龍一","targetTitle":"Merry Christmas Mr Lawrence","candArtist":"Some Other Pianist","candTitle":"Merry Christmas Mr Lawrence","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-Latin artist missing candidate","targetArtist":"坂本龍一","targetTitle":"Merry Christmas Mr Lawrence","candArtist":"","candTitle":"Merry Christmas Mr Lawrence","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"non-ASCII case fold","targetArtist":"MØ","targetTitle":"Merry Christmas Mr Lawrence","candArtist":"mø","candTitle":"Merry Christmas Mr Lawrence","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"one-char non-Latin primary artist","targetArtist":"嵐 & 菅田将暉","targetTitle":"Love so sweet","candArtist":"嵐","candTitle":"Love so sweet","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":true},
{"name":"non-Latin title has no tokens","targetArtist":"DAOKO","targetTitle":"打上花火","candArtist":"DAOKO","candTitle":"打上花火","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false},
{"name":"variant word next to non-Latin letters","targetArtist":"Taylor Swift","targetTitle":"We Are Never Ever Getting Back Together","candArtist":"Taylor Swift","candTitle":"We Are Never Ever Getting Back Together ライブlive","candDurationSec":0,"expectedDurationSec":0,"strictArtistField":true,"match":false}
],
"tralbum":[
{"name":"exact track on album","tralbum":{"artist":"Mike Linden","trackinfo":[{"title":"Paper Planes I: Kites","duration":240.5,"file":{"mp3-128":"https://t4.bcbits.com/stream/kites?token=1"}},{"title":"Paper Planes II: 1903","duration":349.135,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903?token=2"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":"https://t4.bcbits.com/stream/1903?token=2"},
{"name":"song not on album","tralbum":{"artist":"Mike Linden","trackinfo":[{"title":"Paper Planes I: Kites","duration":240.5,"file":{"mp3-128":"https://t4.bcbits.com/stream/kites?token=1"}},{"title":"Paper Planes II: 1903","duration":349.135,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903?token=2"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes","expectedDurationSec":0,"streamUrl":null},
{"name":"blank album artist","tralbum":{"artist":"","trackinfo":[{"title":"Paper Planes II: 1903","duration":349.135,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903?token=2"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":null},
{"name":"original over remix","tralbum":{"artist":"M83","trackinfo":[{"title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/prydz"}},{"title":"Midnight City","duration":243.9,"file":{"mp3-128":"https://t4.bcbits.com/stream/original"}}]},"targetArtist":"M83","targetTitle":"Midnight City","expectedDurationSec":0,"streamUrl":"https://t4.bcbits.com/stream/original"},
{"name":"original mix is the original","tralbum":{"artist":"M83","trackinfo":[{"title":"Midnight City (Original Mix)","duration":243.9,"file":{"mp3-128":"https://t4.bcbits.com/stream/om"}}]},"targetArtist":"M83","targetTitle":"Midnight City","expectedDurationSec":0,"streamUrl":"https://t4.bcbits.com/stream/om"},
{"name":"remixes only","tralbum":{"artist":"M83","trackinfo":[{"title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/prydz"}},{"title":"Midnight City (Remixed)","duration":260.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/remixed"}},{"title":"Midnight City (Rework)","duration":250.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/rework"}}]},"targetArtist":"M83","targetTitle":"Midnight City","expectedDurationSec":0,"streamUrl":null},
{"name":"requested remix","tralbum":{"artist":"M83","trackinfo":[{"title":"Midnight City","duration":243.9,"file":{"mp3-128":"https://t4.bcbits.com/stream/original"}},{"title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/prydz"}},{"title":"Midnight City (Clean Bandit Remix)","duration":300.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/cb"}}]},"targetArtist":"M83","targetTitle":"Midnight City (Eric Prydz Remix)","expectedDurationSec":0,"streamUrl":"https://t4.bcbits.com/stream/prydz"},
{"name":"requested remix with edition word in remixer","tralbum":{"artist":"M83","trackinfo":[{"title":"Midnight City","duration":243.9,"file":{"mp3-128":"https://t4.bcbits.com/stream/original"}},{"title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/prydz"}},{"title":"Midnight City (Clean Bandit Remix)","duration":300.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/cb"}}]},"targetArtist":"M83","targetTitle":"Midnight City (Clean Bandit Remix)","expectedDurationSec":0,"streamUrl":"https://t4.bcbits.com/stream/cb"},
{"name":"requested remix not on album","tralbum":{"artist":"M83","trackinfo":[{"title":"Midnight City","duration":243.9,"file":{"mp3-128":"https://t4.bcbits.com/stream/original"}},{"title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/prydz"}},{"title":"Midnight City (Clean Bandit Remix)","duration":300.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/cb"}}]},"targetArtist":"M83","targetTitle":"Midnight City (Tiesto Remix)","expectedDurationSec":0,"streamUrl":null},
{"name":"remix EP names the requested remixer","tralbum":{"artist":"M83","trackinfo":[{"artist":"Kite Theory","title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/kite"}},{"artist":"Eric Prydz","title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/prydz"}}]},"targetArtist":"M83","targetTitle":"Midnight City (Eric Prydz Remix)","expectedDurationSec":0,"streamUrl":"https://t4.bcbits.com/stream/prydz"},
{"name":"remix EP has no original","tralbum":{"artist":"M83","trackinfo":[{"artist":"Kite Theory","title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/kite"}},{"artist":"Eric Prydz","title":"Midnight City (Eric Prydz Remix)","duration":401.0,"file":{"mp3-128":"https://t4.bcbits.com/stream/prydz"}}]},"targetArtist":"M83","targetTitle":"Midnight City","expectedDurationSec":0,"streamUrl":null},
{"name":"split release track by other artist","tralbum":{"artist":"Mike Linden","trackinfo":[{"artist":"Kite Theory","title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/other"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":null},
{"name":"compilation track by target artist","tralbum":{"artist":"Various Artists","trackinfo":[{"artist":"Mike Linden","title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":"https://t4.bcbits.com/stream/1903"},
{"name":"null track artist uses album artist","tralbum":{"artist":"Mike Linden","trackinfo":[{"artist":null,"title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":"https://t4.bcbits.com/stream/1903"},
{"name":"wrong album artist Mike Lindenberg","tralbum":{"artist":"Mike Lindenberg","trackinfo":[{"title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":null},
{"name":"wrong album artist Mike Linden Tribute","tralbum":{"artist":"Mike Linden Tribute","trackinfo":[{"title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":null},
{"name":"wrong album artist Linden","tralbum":{"artist":"Linden","trackinfo":[{"title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":null},
{"name":"no album artist key","tralbum":{"trackinfo":[{"title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":null},
{"name":"null album artist","tralbum":{"artist":null,"trackinfo":[{"title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":null},
{"name":"no target artist","tralbum":{"artist":"Mike Linden","trackinfo":[{"title":"Paper Planes II: 1903","duration":349.1,"file":{"mp3-128":"https://t4.bcbits.com/stream/1903"}}]},"targetArtist":"","targetTitle":"Paper Planes II: 1903","expectedDurationSec":0,"streamUrl":null}
],
"ubit":[
{"name":"author and track match","info":{"title":"Paper Planes II: 1903","author":"Mike Linden","duration":349.1},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":349,"strictArtistField":true,"match":true},
{"name":"blank author falls back to uploader","info":{"title":"Paper Planes II: 1903","author":" ","uploader":"Mike Linden","duration":349.1},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":349,"strictArtistField":true,"match":true},
{"name":"missing artist metadata","info":{"title":"Paper Planes II: 1903","duration":349.1},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":349,"strictArtistField":true,"match":false},
{"name":"wrong artist","info":{"title":"Paper Planes II: 1903","author":"Kite Theory","duration":349.1},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":349,"strictArtistField":true,"match":false},
{"name":"redirected album page track 0","info":{"title":"Paper Planes I: Kites","author":"Mike Linden","duration":240.5},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":349,"strictArtistField":true,"match":false},
{"name":"unrequested remix","info":{"title":"Paper Planes II: 1903 (Rework)","author":"Mike Linden","duration":349.1},"targetArtist":"Mike Linden","targetTitle":"Paper Planes II: 1903","expectedDurationSec":349,"strictArtistField":true,"match":false}
]
}
"""
