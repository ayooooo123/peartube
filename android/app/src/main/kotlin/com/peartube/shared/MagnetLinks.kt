package com.peartube.shared

import java.util.Locale

private val HEX40 = Regex("^[0-9a-f]{40}$", RegexOption.IGNORE_CASE)
private val BASE32_32 = Regex("^[a-z2-7]{32}$", RegexOption.IGNORE_CASE)
private val BTIH_IN_TEXT = Regex("(?:^|[?&#:\\s])btih:([0-9a-f]{40}|[a-z2-7]{32})(?=$|[&#\\s])", RegexOption.IGNORE_CASE)
private val TRACKER_PREFIX = Regex("^tracker:", RegexOption.IGNORE_CASE)
private const val BASE32_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

/**
 * A BitTorrent magnet link, built the same way as the engine's `buildMagnet`
 * (`src/external/release-parser.js`), so a copied link matches the one the engine plays:
 * `magnet:?xt=urn:btih:<hex>&dn=<title>&tr=<tracker>…`. [infoHash] may be 40 hex characters,
 * 32 base32 characters, or a text that holds `btih:<hash>`. Returns null without a valid hash.
 */
fun buildMagnetLink(infoHash: String, title: String = "", trackers: List<String> = emptyList()): String? {
    val hash = btihHex(infoHash) ?: return null
    val link = StringBuilder("magnet:?xt=urn:btih:").append(hash)
    title.trim().takeIf { it.isNotEmpty() }?.let { link.append("&dn=").append(encodeUriComponent(it)) }
    val seen = HashSet<String>()
    for (raw in trackers) {
        val tracker = raw.replace(TRACKER_PREFIX, "").trim()
        if (tracker.isEmpty() || !seen.add(tracker)) continue
        link.append("&tr=").append(encodeUriComponent(tracker))
    }
    return link.toString()
}

/** True for a `magnet:?` link, so the UI can say "Magnet link" rather than "Link". */
fun isMagnetLink(link: String): Boolean = link.trim().startsWith("magnet:?", ignoreCase = true)

private fun btihHex(input: String): String? {
    val s = input.trim()
    if (s.isEmpty()) return null
    if (HEX40.matches(s)) return s.lowercase(Locale.ROOT)
    if (BASE32_32.matches(s)) return base32Hex(s)
    val raw = BTIH_IN_TEXT.find(s)?.groupValues?.get(1) ?: return null
    return if (raw.length == 40) raw.lowercase(Locale.ROOT) else base32Hex(raw)
}

private fun base32Hex(raw: String): String {
    val out = StringBuilder(40)
    var value = 0
    var bits = 0
    for (c in raw.uppercase(Locale.ROOT)) {
        value = (value shl 5) or BASE32_ALPHA.indexOf(c)
        bits += 5
        if (bits >= 8) {
            bits -= 8
            out.append("%02x".format((value ushr bits) and 0xff))
        }
    }
    return out.toString()
}

/** JavaScript's `encodeURIComponent`: UTF-8 percent-encoding that keeps `A-Z a-z 0-9 - _ . ! ~ * ' ( )`. */
private fun encodeUriComponent(s: String): String {
    val out = StringBuilder(s.length + 16)
    for (b in s.toByteArray(Charsets.UTF_8)) {
        val c = b.toInt() and 0xff
        val ch = c.toChar()
        if (c < 0x80 && (ch.isLetterOrDigit() || ch in "-_.!~*'()")) out.append(ch) else out.append('%').append("%02X".format(c))
    }
    return out.toString()
}
