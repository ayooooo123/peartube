// Generated from spec/external-dto.json.
// Do not edit by hand; run `node scripts/gen-external-dtos.mjs`.
package com.peartube.shared

import com.peartube.app.AcquireJob
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.Entry
import com.peartube.app.MusicMeta
import com.peartube.app.titleArtUrl
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

const val EXTERNAL_KEEP_SECRET = "__KEEP__"
val EXTERNAL_MAX_RESOLUTIONS = listOf("2160p", "1080p", "720p", "480p")
private val EXTERNAL_DEBRID_LABELS = mapOf("realdebrid" to "Real-Debrid", "torbox" to "TorBox", "alldebrid" to "AllDebrid", "premiumize" to "Premiumize", "debridlink" to "Debrid-Link", "torrin" to "Torrin")
private val EXTERNAL_INDEXER_LABELS = mapOf("stremio" to "Stremio", "torznab" to "Torznab", "newznab" to "Newznab", "zilean" to "Zilean", "nyaa" to "Nyaa")
private fun extProviderLabel(table: Map<String, String>, raw: String): String { val c = raw.trim(); return table[c.lowercase(Locale.ROOT)] ?: c.replaceFirstChar { it.uppercase(Locale.ROOT) } }
internal fun extDebridLabel(raw: String): String = extProviderLabel(EXTERNAL_DEBRID_LABELS, raw)
internal fun extIndexerLabel(raw: String): String = extProviderLabel(EXTERNAL_INDEXER_LABELS, raw)
fun extResolveLoopbackUrl(baseUrl: String?, rawUrl: String): String { val c = rawUrl.trim(); if (c.isEmpty() || c.startsWith("http://", true) || c.startsWith("https://", true)) return c; val b = baseUrl?.trim()?.trimEnd('/').orEmpty(); if (b.isEmpty()) return c; return if (c.startsWith("/")) "$b$c" else "$b/$c" }
internal fun extDirectHttpUrlOrBlank(raw: String): String = raw.trim().takeIf { it.startsWith("https://", true) || it.startsWith("http://", true) }.orEmpty()
internal fun JSONObject.extPutSecret(key: String, clearKey: String, secret: String?, clear: Boolean, hasExisting: Boolean, trim: Boolean = true) { when { clear -> put(clearKey, true); !secret.isNullOrBlank() -> put(key, if (trim) secret.trim() else secret); hasExisting -> put(key, EXTERNAL_KEEP_SECRET) } }
internal inline fun <T> JSONObject.extMapObjArray(key: String, transform: (JSONObject) -> T?): List<T> { val arr = optJSONArray(key) ?: return emptyList(); return (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.let(transform) } }
internal fun extCleanString(json: JSONObject?, key: String): String = if (json == null || !json.has(key) || json.isNull(key)) "" else json.optString(key).trim()
internal fun extOptInt(json: JSONObject?, key: String): Int? = if (json == null || !json.has(key) || json.isNull(key)) null else when (val r = json.opt(key)) { is Number -> r.toInt(); is String -> r.trim().toIntOrNull(); else -> null }
internal fun extStringList(arr: JSONArray?): List<String> { if (arr == null || arr.length() == 0) return emptyList(); val out = ArrayList<String>(arr.length()); for (i in 0 until arr.length()) { if (!arr.isNull(i)) { val s = arr.optString(i).trim(); if (s.isNotEmpty()) out += s } }; return out }
internal fun extParsePearTubeHitsFallback(arr: JSONArray?, baseUrl: String?): ExternalPearTubeHits { if (arr == null || arr.length() == 0) return ExternalPearTubeHits(); val lib = mutableListOf<Entry>(); val glob = mutableListOf<ExternalGlobalHit>(); for (i in 0 until arr.length()) { val obj = arr.optJSONObject(i) ?: continue; val k = extCleanString(obj, "sourceKind").lowercase(Locale.ROOT); if (k == "peartube-global" || (k != "peartube-library" && extCleanString(obj, "streamUrl").isEmpty() && extCleanString(obj, "magnetUrl").isNotEmpty())) glob += ExternalGlobalHit.from(obj) else extParseSafeEntry(obj, baseUrl)?.let { lib += it } }; return ExternalPearTubeHits(library = lib, global = glob) }
internal fun extParseSafeEntry(json: JSONObject, baseUrl: String?): Entry? { val key = extCleanString(json, "key"); val id = extCleanString(json, "id"); val title = extCleanString(json, "title"); val streamUrl = extResolveLoopbackUrl(baseUrl, extCleanString(json, "streamUrl")); if (key.isEmpty() && streamUrl.isEmpty()) return null; val ek = key.ifEmpty { id.ifEmpty { streamUrl } }; return Entry(key = ek, id = id.ifEmpty { ek }, title = title.ifEmpty { id.ifEmpty { "Video" } }, size = json.optLong("size", 0L).coerceAtLeast(0L), sha256 = extCleanString(json, "sha256"), local = json.optBoolean("local", false), cachedBytes = json.optLong("cachedBytes", 0L).coerceAtLeast(0L), pinned = json.optBoolean("pinned", false), isPrivate = json.optBoolean("private", false), epoch = json.optLong("epoch", 0L), locked = json.optBoolean("locked", false), streamUrl = streamUrl, magnetUrl = extCleanString(json, "magnetUrl"), downloadUrl = extCleanString(json, "downloadUrl").takeIf { it.isNotEmpty() }, source = extCleanString(json, "source"), sourceKind = extCleanString(json, "sourceKind"), season = extOptInt(json, "season"), episode = extOptInt(json, "episode"), seriesKey = extCleanString(json, "seriesKey"), baseTitle = extCleanString(json, "baseTitle").ifBlank { title }, year = extCleanString(json, "year").takeIf { it.isNotEmpty() }, music = MusicMeta.from(json.optJSONObject("music")), playable = if (json.has("playable") && !json.isNull("playable")) json.optBoolean("playable", false) else null, seeders = json.optInt("seeders", 0), swarmState = extCleanString(json, "swarmState").ifBlank { "idle" }, healthOpen = json.optBoolean("open", false)) }

data class ExternalDebridConfig(
    val id: String = "",
    val type: String,
    val name: String = "",
    val enabled: Boolean = true,
    val priority: Int = 0,
    val baseUrl: String = "",
    val autoClearQueue: Boolean = false,
    val hasApiKey: Boolean = false,
    val apiKeyPreview: String = "",
) {
    val displayName: String get() = name.ifBlank { extDebridLabel(type) }
    fun toPatchJson(apiKey: String? = null, clearKey: Boolean = false): JSONObject {
        return JSONObject().apply {
            if (id.isNotBlank()) put("id", id)
            put("type", type.trim().lowercase(Locale.ROOT))
            if (name.isNotBlank()) put("name", name.trim())
            put("enabled", enabled)
            put("priority", priority)
            if (baseUrl.isNotBlank()) put("baseUrl", baseUrl.trim())
            put("autoClearQueue", autoClearQueue)
            extPutSecret("apiKey", "clearKey", apiKey, clearKey, hasApiKey)
        }
    }
    companion object {
        fun from(json: JSONObject): ExternalDebridConfig {
            return ExternalDebridConfig(
                id = extCleanString(json, "id"),
                type = extCleanString(json, "type").lowercase(Locale.ROOT),
                name = extCleanString(json, "name"),
                enabled = json.optBoolean("enabled", true),
                priority = json.optInt("priority", 0),
                baseUrl = extCleanString(json, "baseUrl"),
                autoClearQueue = json.optBoolean("autoClearQueue", false),
                hasApiKey = json.optBoolean("hasApiKey", false),
                apiKeyPreview = extCleanString(json, "apiKeyPreview"),
            )
        }
    }
}

data class ExternalIndexerConfig(
    val id: String = "",
    val type: String,
    val preset: String = "",
    val name: String = "",
    val enabled: Boolean = true,
    val priority: Int = 0,
    val url: String = "",
    val categories: String = "",
    val hasApiKey: Boolean = false,
    val apiKeyPreview: String = "",
) {
    val displayName: String get() = name.ifBlank { extIndexerLabel(type) }
    fun toPatchJson(apiKey: String? = null, clearKey: Boolean = false): JSONObject {
        return JSONObject().apply {
            if (id.isNotBlank()) put("id", id)
            put("type", type.trim().lowercase(Locale.ROOT))
            if (preset.isNotBlank()) put("preset", preset.trim().lowercase(Locale.ROOT))
            if (name.isNotBlank()) put("name", name.trim())
            put("enabled", enabled)
            put("priority", priority)
            if (url.isNotBlank()) put("url", url.trim())
            if (categories.isNotBlank()) put("categories", categories.trim())
            extPutSecret("apiKey", "clearKey", apiKey, clearKey, hasApiKey)
        }
    }
    companion object {
        fun from(json: JSONObject): ExternalIndexerConfig {
            return ExternalIndexerConfig(
                id = extCleanString(json, "id"),
                type = extCleanString(json, "type").lowercase(Locale.ROOT),
                preset = extCleanString(json, "preset").lowercase(Locale.ROOT),
                name = extCleanString(json, "name"),
                enabled = json.optBoolean("enabled", true),
                priority = json.optInt("priority", 0),
                url = extCleanString(json, "url"),
                categories = extCleanString(json, "categories"),
                hasApiKey = json.optBoolean("hasApiKey", false),
                apiKeyPreview = extCleanString(json, "apiKeyPreview"),
            )
        }
    }
}

data class ExternalUsenetServerConfig(
    val id: String = "",
    val name: String = "",
    val enabled: Boolean = true,
    val host: String = "",
    val port: Int = 563,
    val tls: Boolean = true,
    val username: String = "",
    val connections: Int = 4,
    val hasPassword: Boolean = false,
) {
    val displayName: String get() = name.ifBlank { host }
    fun toPatchJson(password: String? = null, clearPassword: Boolean = false): JSONObject {
        return JSONObject().apply {
            if (id.isNotBlank()) put("id", id)
            if (name.isNotBlank()) put("name", name.trim())
            put("enabled", enabled)
            put("host", host.trim())
            put("port", port)
            put("tls", tls)
            if (username.isNotBlank()) put("username", username.trim())
            put("connections", connections.coerceIn(1, 32))
            extPutSecret("password", "clearPassword", password, clearPassword, hasPassword, trim = false)
        }
    }
    companion object {
        fun from(json: JSONObject): ExternalUsenetServerConfig {
            return ExternalUsenetServerConfig(
                id = extCleanString(json, "id"),
                name = extCleanString(json, "name"),
                enabled = json.optBoolean("enabled", true),
                host = extCleanString(json, "host"),
                port = json.optInt("port", if (json.optBoolean("tls", true)) 563 else 119),
                tls = json.optBoolean("tls", true),
                username = extCleanString(json, "username"),
                connections = json.optInt("connections", 4).coerceIn(1, 32),
                hasPassword = json.optBoolean("hasPassword", false),
            )
        }
    }
}

data class ExternalUsenetBridgeConfig(
    val enabled: Boolean = false,
    val type: String = "nzbdav",
    val url: String = "",
    val hasApiKey: Boolean = false,
    val apiKeyPreview: String = "",
) {
    fun toPatchJson(apiKey: String? = null, clearKey: Boolean = false): JSONObject {
        return JSONObject().apply {
            put("enabled", enabled)
            put("type", type.trim().lowercase(Locale.ROOT).ifBlank { "nzbdav" })
            put("url", url.trim())
            extPutSecret("apiKey", "clearKey", apiKey, clearKey, hasApiKey)
        }
    }
    companion object {
        fun from(json: JSONObject?): ExternalUsenetBridgeConfig {
            if (json == null) return ExternalUsenetBridgeConfig()
            return ExternalUsenetBridgeConfig(
                enabled = json.optBoolean("enabled", false),
                type = extCleanString(json, "type").lowercase(Locale.ROOT).ifBlank { "nzbdav" },
                url = extCleanString(json, "url"),
                hasApiKey = json.optBoolean("hasApiKey", false),
                apiKeyPreview = extCleanString(json, "apiKeyPreview"),
            )
        }
    }
}

data class ExternalUsenetConfig(
    val servers: List<ExternalUsenetServerConfig> = emptyList(),
    val bridge: ExternalUsenetBridgeConfig = ExternalUsenetBridgeConfig(),
) {
    companion object {
        fun from(json: JSONObject?): ExternalUsenetConfig {
            if (json == null) return ExternalUsenetConfig()
            return ExternalUsenetConfig(
                servers = json.extMapObjArray("servers", ExternalUsenetServerConfig::from),
                bridge = ExternalUsenetBridgeConfig.from(json.optJSONObject("bridge")),
            )
        }
    }
}

data class ExternalTorrentConfig(
    val enabled: Boolean = true,
    val engineUrl: String = "",
    val cacheMaxMb: Int = 512,
    val maxConnections: Int = 64,
    val seedingEnabled: Boolean = false,
    val maxUploadKbps: Int = 0,
    val seedRatioLimit: Double = 1.0,
    val dhtEnabled: Boolean = true,
) {
    fun clamped(): ExternalTorrentConfig = copy(engineUrl = engineUrl.trim(), cacheMaxMb = cacheMaxMb.coerceIn(64, 32768), maxConnections = maxConnections.coerceIn(8, 256), maxUploadKbps = maxUploadKbps.coerceIn(0, 1000000), seedRatioLimit = (seedRatioLimit.takeIf { it.isFinite() } ?: 1.0).coerceIn(0.0, 100.0))
    fun toPatchJson(): JSONObject {
        val c = clamped()
        return JSONObject().apply {
            put("enabled", c.enabled)
            put("engineUrl", c.engineUrl)
            put("cacheMaxMb", c.cacheMaxMb)
            put("maxConnections", c.maxConnections)
            put("seedingEnabled", c.seedingEnabled)
            put("maxUploadKbps", c.maxUploadKbps)
            put("seedRatioLimit", c.seedRatioLimit)
            put("dhtEnabled", c.dhtEnabled)
        }
    }
    companion object {
        fun from(json: JSONObject?): ExternalTorrentConfig {
            if (json == null) return ExternalTorrentConfig()
            return ExternalTorrentConfig(
                enabled = json.optBoolean("enabled", true),
                engineUrl = extCleanString(json, "engineUrl"),
                cacheMaxMb = json.optInt("cacheMaxMb", 512).coerceIn(64, 32768),
                maxConnections = json.optInt("maxConnections", 64).coerceIn(8, 256),
                seedingEnabled = json.optBoolean("seedingEnabled", false),
                maxUploadKbps = json.optInt("maxUploadKbps", 0).coerceIn(0, 1000000),
                seedRatioLimit = (json.optDouble("seedRatioLimit", 1.0).takeIf { it.isFinite() } ?: 1.0).coerceIn(0.0, 100.0),
                dhtEnabled = json.optBoolean("dhtEnabled", true),
            )
        }
    }
}

data class ExternalHomeRelayConfig(
    val enabled: Boolean = false,
    val url: String = "",
    val hasApiToken: Boolean = false,
    val apiTokenPreview: String = "",
) {
    fun toPatchJson(apiToken: String? = null, clearToken: Boolean = false): JSONObject {
        return JSONObject().apply {
            put("enabled", enabled)
            put("url", url.trim())
            extPutSecret("apiToken", "clearToken", apiToken, clearToken, hasApiToken)
        }
    }
    companion object {
        fun from(json: JSONObject?): ExternalHomeRelayConfig {
            if (json == null) return ExternalHomeRelayConfig()
            return ExternalHomeRelayConfig(
                enabled = json.optBoolean("enabled", false),
                url = extCleanString(json, "url"),
                hasApiToken = json.optBoolean("hasApiToken", false),
                apiTokenPreview = extCleanString(json, "apiTokenPreview"),
            )
        }
    }
}

data class ExternalRankingConfig(
    val maxResolution: String = "2160p",
    val preferCached: Boolean = true,
    val preferHdr: Boolean = true,
    val preferRemux: Boolean = false,
    val maxSizeGb: Double = 0.0,
    val minSizeMb: Double = 0.0,
    val excludeCam: Boolean = true,
    val exclude3d: Boolean = true,
    val preferredTerms: List<String> = emptyList(),
    val excludedTerms: List<String> = emptyList(),
) {
    fun toPatchJson(): JSONObject {
        return JSONObject().apply {
            put("maxResolution", maxResolution.ifBlank { "2160p" })
            put("preferCached", preferCached)
            put("preferHdr", preferHdr)
            put("preferRemux", preferRemux)
            put("maxSizeGb", maxSizeGb)
            put("minSizeMb", minSizeMb)
            put("excludeCam", excludeCam)
            put("exclude3d", exclude3d)
            put("preferredTerms", JSONArray(preferredTerms))
            put("excludedTerms", JSONArray(excludedTerms))
        }
    }
    companion object {
        fun from(json: JSONObject?): ExternalRankingConfig {
            if (json == null) return ExternalRankingConfig()
            return ExternalRankingConfig(
                maxResolution = extCleanString(json, "maxResolution").ifBlank { "2160p" },
                preferCached = json.optBoolean("preferCached", true),
                preferHdr = json.optBoolean("preferHdr", true),
                preferRemux = json.optBoolean("preferRemux", false),
                maxSizeGb = (json.optDouble("maxSizeGb", 0.0).takeIf { it.isFinite() } ?: 0.0),
                minSizeMb = (json.optDouble("minSizeMb", 0.0).takeIf { it.isFinite() } ?: 0.0),
                excludeCam = json.optBoolean("excludeCam", true),
                exclude3d = json.optBoolean("exclude3d", true),
                preferredTerms = extStringList(json.optJSONArray("preferredTerms")),
                excludedTerms = extStringList(json.optJSONArray("excludedTerms")),
            )
        }
    }
}

data class ExternalTorrentCapability(
    val available: Boolean = false,
    val mode: String = "",
    val enabled: Boolean = false,
    val engineUrl: String = "",
    val activeTorrents: Int = 0,
    val cacheBytes: Long = 0L,
    val cacheMaxBytes: Long = 0L,
    val seedingEnabled: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject?): ExternalTorrentCapability {
            if (json == null) return ExternalTorrentCapability()
            return ExternalTorrentCapability(
                available = json.optBoolean("available", false),
                mode = extCleanString(json, "mode").ifBlank { if (json.optBoolean("enabled", false)) "embedded" else "disabled" },
                enabled = json.optBoolean("enabled", false),
                engineUrl = extCleanString(json, "engineUrl"),
                activeTorrents = json.optInt("activeTorrents", 0).coerceAtLeast(0),
                cacheBytes = json.optLong("cacheBytes", 0L).coerceAtLeast(0L),
                cacheMaxBytes = json.optLong("cacheMaxBytes", 0L).coerceAtLeast(0L),
                seedingEnabled = json.optBoolean("seedingEnabled", false),
            )
        }
    }
}

data class ExternalCapabilities(
    val debridCount: Int = 0,
    val indexerCount: Int = 0,
    val usenetReady: Boolean = false,
    val torrent: ExternalTorrentCapability = ExternalTorrentCapability(),
    val torrentAvailable: Boolean = false,
    val torrentMode: String = "",
    val p2pMagnetIndex: Boolean = false,
    val homeRelayConfigured: Boolean = false,
    val ready: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject?): ExternalCapabilities {
            if (json == null) return ExternalCapabilities()
            val _torrentCap = ExternalTorrentCapability.from(json.optJSONObject("torrent"))
            return ExternalCapabilities(
                debridCount = json.optInt("debridCount", 0),
                indexerCount = json.optInt("indexerCount", 0),
                usenetReady = json.optBoolean("usenetReady", false),
                torrent = _torrentCap,
                torrentAvailable = if (json.has("torrentAvailable") && !json.isNull("torrentAvailable")) json.optBoolean("torrentAvailable", _torrentCap.available) else _torrentCap.available,
                torrentMode = extCleanString(json, "torrentMode").ifBlank { _torrentCap.mode },
                p2pMagnetIndex = json.optBoolean("p2pMagnetIndex", false),
                homeRelayConfigured = json.optBoolean("homeRelayConfigured", false),
                ready = json.optBoolean("ready", false),
            )
        }
    }
}

data class ExternalStreamingConfig(
    val version: Int = 1,
    val allowExternalOverClearnet: Boolean = false,
    val shareMagnetIndex: Boolean = true,
    val hasTmdbApiKey: Boolean = false,
    val tmdbApiKeyPreview: String = "",
    val debrid: List<ExternalDebridConfig> = emptyList(),
    val indexers: List<ExternalIndexerConfig> = emptyList(),
    val usenet: ExternalUsenetConfig = ExternalUsenetConfig(),
    val torrent: ExternalTorrentConfig = ExternalTorrentConfig(),
    val homeRelay: ExternalHomeRelayConfig = ExternalHomeRelayConfig(),
    val ranking: ExternalRankingConfig = ExternalRankingConfig(),
    val updatedAt: Long = 0L,
    val capabilities: ExternalCapabilities = ExternalCapabilities(),
) {
    companion object {
        fun from(json: JSONObject): ExternalStreamingConfig {
            return ExternalStreamingConfig(
                version = json.optInt("version", 1),
                allowExternalOverClearnet = json.optBoolean("allowExternalOverClearnet", false),
                shareMagnetIndex = json.optBoolean("shareMagnetIndex", true),
                hasTmdbApiKey = json.optBoolean("hasTmdbApiKey", false),
                tmdbApiKeyPreview = extCleanString(json, "tmdbApiKeyPreview"),
                debrid = json.extMapObjArray("debrid", ExternalDebridConfig::from),
                indexers = json.extMapObjArray("indexers", ExternalIndexerConfig::from),
                usenet = ExternalUsenetConfig.from(json.optJSONObject("usenet")),
                torrent = ExternalTorrentConfig.from(json.optJSONObject("torrent")),
                homeRelay = ExternalHomeRelayConfig.from(json.optJSONObject("homeRelay")),
                ranking = ExternalRankingConfig.from(json.optJSONObject("ranking")),
                updatedAt = json.optLong("updatedAt", 0L).coerceAtLeast(0L),
                capabilities = ExternalCapabilities.from(json.optJSONObject("capabilities")),
            )
        }
    }
}

data class ExternalTestResult(
    val ok: Boolean,
    val detail: String = "",
) {
    companion object {
        fun from(json: JSONObject): ExternalTestResult {
            val _ok = json.optBoolean("ok", true)
            return ExternalTestResult(
                ok = _ok,
                detail = extCleanString(json, "detail").ifBlank { extCleanString(json, "message") }.ifBlank { extCleanString(json, "error") }.ifBlank { if (_ok) "Connection succeeded" else "Connection failed" },
            )
        }
    }
}

data class ExternalScorePart(
    val label: String,
    val points: Int,
) {
    companion object {
        fun from(json: JSONObject): ExternalScorePart {
            return ExternalScorePart(
                label = extCleanString(json, "label"),
                points = json.optInt("points", 0),
            )
        }
    }
}

data class ExternalIndexerError(
    val indexer: String = "",
    val message: String = "",
) {
    companion object {
        fun from(json: JSONObject): ExternalIndexerError {
            return ExternalIndexerError(
                indexer = extCleanString(json, "indexer").ifBlank { extCleanString(json, "name") }.ifBlank { extCleanString(json, "source") },
                message = extCleanString(json, "error").ifBlank { extCleanString(json, "message") },
            )
        }
    }
}

data class ExternalCandidate(
    val id: String,
    val title: String,
    val filename: String = "",
    val kind: String = "magnet",
    val infoHash: String = "",
    val fileIdx: Int? = null,
    val sizeBytes: Long = 0L,
    val seeders: Int = 0,
    val relays: Int = 0,
    val sourceKind: String = "",
    val providerType: String = "",
    val playable: Boolean = true,
    val cached: Boolean = false,
    val cachedProviders: List<String> = emptyList(),
    val cachedBy: List<String> = emptyList(),
    val indexers: List<String> = emptyList(),
    val trackers: List<String> = emptyList(),
    val badges: List<String> = emptyList(),
    val score: Int = 0,
    val rejected: Boolean = false,
    val rejectedReason: String = "",
    val scoreBreakdown: List<ExternalScorePart> = emptyList(),
    val resolution: String = "",
    val quality: String = "",
    val hdr: String = "",
    val source: String = "",
    val codec: String = "",
    val audio: String = "",
    val channels: String = "",
) {
    val displayTitle: String get() = title.ifBlank { filename }.ifBlank { "Release" }
    val isP2pMagnet: Boolean get() = sourceKind.equals("p2p-magnet", ignoreCase = true) || indexers.any { it.equals("PearTube P2P", ignoreCase = true) }
    companion object {
        fun from(json: JSONObject): ExternalCandidate {
            val parsed = json.optJSONObject("parsed")
            val mergedCached = (extStringList(json.optJSONArray("cachedProviders")) + extStringList(json.optJSONArray("cachedBy"))).distinct()
            val resolvedRejected = json.optBoolean("rejected", false)
            val resolvedResolution = extCleanString(json, "resolution").ifBlank { extCleanString(parsed, "resolution") }
            return ExternalCandidate(
                id = extCleanString(json, "id"),
                title = extCleanString(json, "title"),
                filename = extCleanString(json, "filename"),
                kind = extCleanString(json, "kind").lowercase(Locale.ROOT).ifBlank { "magnet" },
                infoHash = extCleanString(json, "infoHash"),
                fileIdx = extOptInt(json, "fileIdx")?.takeIf { it >= 0 },
                sizeBytes = json.optLong("sizeBytes", 0L).coerceAtLeast(0L),
                seeders = json.optInt("seeders", 0).coerceAtLeast(0),
                relays = json.optInt("relays", 0).coerceAtLeast(0),
                sourceKind = extCleanString(json, "sourceKind"),
                providerType = extCleanString(json, "providerType"),
                playable = if (json.has("playable") && !json.isNull("playable")) json.optBoolean("playable", !resolvedRejected) else !resolvedRejected,
                cached = json.optBoolean("cached", false),
                cachedProviders = mergedCached,
                cachedBy = mergedCached,
                indexers = extStringList(json.optJSONArray("indexers")),
                trackers = extStringList(json.optJSONArray("trackers")),
                badges = extStringList(json.optJSONArray("badges")).ifEmpty { extStringList(parsed?.optJSONArray("badges")) },
                score = json.optInt("score", 0),
                rejected = resolvedRejected,
                rejectedReason = extCleanString(json, "rejectedReason"),
                scoreBreakdown = json.extMapObjArray("scoreBreakdown", ExternalScorePart::from),
                resolution = resolvedResolution,
                quality = extCleanString(json, "quality").ifBlank { resolvedResolution },
                hdr = extCleanString(parsed, "hdr"),
                source = extCleanString(parsed, "source"),
                codec = extCleanString(parsed, "codec"),
                audio = extCleanString(parsed, "audio"),
                channels = extCleanString(parsed, "channels"),
            )
        }
    }
}

data class ExternalGlobalHit(
    val key: String = "",
    val id: String = "",
    val title: String = "",
    val magnetUrl: String = "",
    val size: Long = 0L,
    val relays: Int = 1,
    val source: String = "",
) {
    companion object {
        fun from(json: JSONObject): ExternalGlobalHit {
            return ExternalGlobalHit(
                key = extCleanString(json, "key"),
                id = extCleanString(json, "id"),
                title = extCleanString(json, "title"),
                magnetUrl = extCleanString(json, "magnetUrl"),
                size = json.optLong("size", 0L).coerceAtLeast(0L),
                relays = json.optInt("relays", 1).coerceAtLeast(0),
                source = extCleanString(json, "source").ifBlank { extCleanString(json, "peer") },
            )
        }
    }
}

data class ExternalSearchCounts(
    val peartube: Int = 0,
    val p2pMagnets: Int = 0,
    val externalIndexers: Int = 0,
) {
    companion object {
        fun from(json: JSONObject?): ExternalSearchCounts {
            if (json == null) return ExternalSearchCounts()
            return ExternalSearchCounts(
                peartube = json.optInt("peartube", 0).coerceAtLeast(0),
                p2pMagnets = json.optInt("p2pMagnets", 0).coerceAtLeast(0),
                externalIndexers = json.optInt("externalIndexers", 0).coerceAtLeast(0),
            )
        }
    }
}

data class ExternalPearTubeHits(
    val library: List<Entry> = emptyList(),
    val global: List<ExternalGlobalHit> = emptyList(),
) {
    val isEmpty: Boolean get() = library.isEmpty() && global.isEmpty()
    val totalCount: Int get() = library.size + global.size
    companion object {
        fun from(json: JSONObject?, baseUrl: String?): ExternalPearTubeHits {
            if (json == null) return ExternalPearTubeHits()
            return ExternalPearTubeHits(
                library = json.extMapObjArray("library") { extParseSafeEntry(it, baseUrl) },
                global = json.extMapObjArray("global", ExternalGlobalHit::from),
            )
        }
    }
}

data class ExternalSearchResult(
    val id: String = "",
    val imdbId: String = "",
    val type: String = "movie",
    val season: Int? = null,
    val episode: Int? = null,
    val query: String = "",
    val peartube: ExternalPearTubeHits = ExternalPearTubeHits(),
    val candidates: List<ExternalCandidate> = emptyList(),
    val counts: ExternalSearchCounts = ExternalSearchCounts(),
    val errors: List<ExternalIndexerError> = emptyList(),
    val warnings: List<String> = emptyList(),
    val homeRelayConfigured: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject, baseUrl: String?): ExternalSearchResult {
            val candidates = json.extMapObjArray("candidates", ExternalCandidate::from); val errors = json.extMapObjArray("errors", ExternalIndexerError::from)
            val parsedPearTube = ExternalPearTubeHits.from(json.optJSONObject("peartube"), baseUrl)
            val peartube = if (!parsedPearTube.isEmpty) parsedPearTube else extParsePearTubeHitsFallback(json.optJSONArray("peartubeHits"), baseUrl)
            val counts = json.optJSONObject("counts")?.let(ExternalSearchCounts::from) ?: ExternalSearchCounts(peartube = peartube.totalCount, p2pMagnets = candidates.count { it.isP2pMagnet }, externalIndexers = candidates.count { !it.isP2pMagnet })
            return ExternalSearchResult(id = extCleanString(json, "id"), imdbId = extCleanString(json, "imdbId"), type = extCleanString(json, "type").ifBlank { "movie" }, season = extOptInt(json, "season"), episode = extOptInt(json, "episode"), query = extCleanString(json, "query"), peartube = peartube, candidates = candidates, counts = counts, errors = errors, warnings = extStringList(json.optJSONArray("warnings")), homeRelayConfigured = json.optBoolean("homeRelayConfigured", false))
        }
    }
}

data class ExternalPlayResult(
    val mode: String,
    val kind: String = "",
    val source: String = "",
    val entry: Entry? = null,
    val token: String = "",
    val streamToken: String = "",
    val streamUrl: String = "",
    val directUrl: String = "",
    val filename: String = "",
    val sizeBytes: Long = 0L,
    val provider: String = "",
    val candidate: ExternalCandidate? = null,
    val candidates: List<ExternalCandidate> = emptyList(),
    val errors: List<ExternalIndexerError> = emptyList(),
    val canSaveToPearTube: Boolean = false,
    val canSave: Boolean = false,
    val cached: Boolean = false,
    val homeRelayConfigured: Boolean = false,
) {
    val isPearTube: Boolean get() = mode.equals("peartube", ignoreCase = true) || kind.equals("peartube", ignoreCase = true)
    val isExternal: Boolean get() = !isPearTube && (mode.equals("external", ignoreCase = true) || kind.equals("stream", ignoreCase = true))
    val playbackUrl: String get() = extDirectHttpUrlOrBlank(directUrl).ifBlank { streamUrl.trim() }
    companion object {
        fun from(json: JSONObject, baseUrl: String?): ExternalPlayResult {
            val entry = json.optJSONObject("entry")?.let { extParseSafeEntry(it, baseUrl) }; val rawStream = extCleanString(json, "streamUrl").ifBlank { entry?.streamUrl.orEmpty() }
            val candidate = json.optJSONObject("candidate")?.let(ExternalCandidate::from); val rawKind = extCleanString(json, "kind").lowercase(Locale.ROOT); val rawMode = extCleanString(json, "mode").lowercase(Locale.ROOT)
            val resolvedMode = when { rawMode.isNotBlank() -> rawMode; rawKind == "peartube" -> "peartube"; else -> "external" }
            val rawToken = extCleanString(json, "token"); val rawStreamToken = extCleanString(json, "streamToken")
            val canSaveVal = if (json.has("canSaveToPearTube") && !json.isNull("canSaveToPearTube")) json.optBoolean("canSaveToPearTube", false) else json.optBoolean("canSave", false)
            val cachedVal = if (json.has("cached") && !json.isNull("cached")) json.optBoolean("cached", false) else candidate?.cached == true
            return ExternalPlayResult(mode = resolvedMode, kind = rawKind.ifBlank { if (resolvedMode == "peartube") "peartube" else "stream" }, source = extCleanString(json, "source"), entry = entry?.copy(streamUrl = extResolveLoopbackUrl(baseUrl, entry.streamUrl)), token = rawToken.ifBlank { rawStreamToken }, streamToken = rawStreamToken.ifBlank { rawToken }, streamUrl = extResolveLoopbackUrl(baseUrl, rawStream), directUrl = extDirectHttpUrlOrBlank(extCleanString(json, "directUrl")), filename = extCleanString(json, "filename"), sizeBytes = json.optLong("sizeBytes", 0L).coerceAtLeast(0L), provider = extCleanString(json, "provider"), candidate = candidate, candidates = json.extMapObjArray("candidates", ExternalCandidate::from), errors = json.extMapObjArray("errors", ExternalIndexerError::from), canSaveToPearTube = canSaveVal, canSave = canSaveVal, cached = cachedVal, homeRelayConfigured = json.optBoolean("homeRelayConfigured", false))
        }
    }
}

data class ExternalRefreshResult(
    val ok: Boolean = false,
    val refreshed: Boolean = false,
    val token: String = "",
    val streamUrl: String = "",
    val directUrl: String = "",
    val provider: String = "",
) {
    val playbackUrl: String get() = extDirectHttpUrlOrBlank(directUrl).ifBlank { streamUrl.trim() }
    companion object {
        fun from(json: JSONObject, baseUrl: String?): ExternalRefreshResult {
            return ExternalRefreshResult(
                ok = json.optBoolean("ok", false),
                refreshed = json.optBoolean("refreshed", false),
                token = extCleanString(json, "token"),
                streamUrl = extResolveLoopbackUrl(baseUrl, extCleanString(json, "streamUrl")),
                directUrl = extDirectHttpUrlOrBlank(extCleanString(json, "directUrl")),
                provider = extCleanString(json, "provider"),
            )
        }
    }
}

data class ExternalSaveResult(
    val target: String = "local",
    val id: String = "",
    val title: String = "",
    val job: AcquireJob? = null,
) {
    companion object {
        fun from(json: JSONObject): ExternalSaveResult {
            return ExternalSaveResult(
                target = extCleanString(json, "target").ifBlank { "local" },
                id = extCleanString(json, "id"),
                title = extCleanString(json, "title"),
                job = json.optJSONObject("job")?.let(AcquireJob::from),
            )
        }
    }
}

data class CatalogBrowseItem(
    val imdbId: String,
    val id: String,
    val type: String = "movie",
    val title: String,
    val year: Int? = null,
    val rating: String = "",
    val runtime: String = "",
    val genres: List<String> = emptyList(),
    val description: String = "",
    val poster: String = "",
    val backdrop: String = "",
    val inLibrary: Boolean = false,
    val savedLocally: Boolean = false,
    val libraryCopies: Int = 0,
) {
    val isSeries: Boolean get() = type.equals("series", ignoreCase = true)
    fun toCinemaDiscoverItem(): CinemaDiscoverItem = CinemaDiscoverItem(imdbId = imdbId, kind = if (isSeries) "series" else "movie", title = title, year = year?.toString().orEmpty(), rating = rating, runtime = runtime, genres = genres, description = description, posterUrl = poster, backdropUrl = backdrop, cast = emptyList())
    companion object {
        fun from(json: JSONObject, baseUrl: String?): CatalogBrowseItem {
            val _imdbId = extCleanString(json, "imdbId")
            return CatalogBrowseItem(
                imdbId = _imdbId,
                id = extCleanString(json, "id").ifBlank { if (_imdbId.isNotBlank()) "imdb:$_imdbId" else "" },
                type = extCleanString(json, "type").lowercase(Locale.ROOT).ifBlank { "movie" },
                title = extCleanString(json, "title").ifBlank { _imdbId },
                year = extOptInt(json, "year"),
                rating = extCleanString(json, "rating"),
                runtime = extCleanString(json, "runtime"),
                genres = extStringList(json.optJSONArray("genres")),
                description = extCleanString(json, "description"),
                poster = extResolveLoopbackUrl(baseUrl, extCleanString(json, "poster")),
                backdrop = extResolveLoopbackUrl(baseUrl, extCleanString(json, "backdrop")),
                inLibrary = json.optBoolean("inLibrary", false),
                savedLocally = json.optBoolean("savedLocally", false),
                libraryCopies = json.optInt("libraryCopies", 0).coerceAtLeast(0),
            )
        }
    }
}

data class CatalogBrowseResult(
    val items: List<CatalogBrowseItem> = emptyList(),
    val source: String = "",
    val note: String? = null,
    val error: String? = null,
    val provisional: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject, baseUrl: String?): CatalogBrowseResult {
            return CatalogBrowseResult(
                items = json.extMapObjArray("items") { CatalogBrowseItem.from(it, baseUrl) },
                source = extCleanString(json, "source"),
                note = extCleanString(json, "note").takeIf { it.isNotEmpty() },
                error = extCleanString(json, "error").takeIf { it.isNotEmpty() },
                provisional = json.optBoolean("provisional", false),
            )
        }
    }
}

data class CatalogEpisode(
    val id: String,
    val season: Int,
    val episode: Int,
    val title: String,
    val overview: String = "",
    val released: String = "",
    val thumbnail: String = "",
    val inLibrary: Boolean = false,
    val rating: String = "",
) {
    val codeLabel: String get() = "S%02dE%02d".format(Locale.ROOT, season, episode)
    companion object {
        fun from(json: JSONObject, baseUrl: String?): CatalogEpisode {
            val _season = json.optInt("season", 1)
            val _episode = json.optInt("episode", 1)
            return CatalogEpisode(
                id = extCleanString(json, "id"),
                season = _season,
                episode = _episode,
                title = extCleanString(json, "title").ifBlank { "Episode $_episode" },
                overview = extCleanString(json, "overview"),
                released = extCleanString(json, "released"),
                thumbnail = extResolveLoopbackUrl(baseUrl, extCleanString(json, "thumbnail")),
                inLibrary = json.optBoolean("inLibrary", false),
                rating = extCleanString(json, "rating"),
            )
        }
    }
}

data class CatalogTitleDetail(
    val imdbId: String,
    val id: String,
    val type: String = "movie",
    val title: String,
    val year: Int? = null,
    val rating: String = "",
    val runtime: String = "",
    val genres: List<String> = emptyList(),
    val description: String = "",
    val cast: List<String> = emptyList(),
    val director: List<String> = emptyList(),
    val poster: String = "",
    val backdrop: String = "",
    val source: String = "",
    val inLibrary: Boolean = false,
    val savedLocally: Boolean = false,
    val libraryCopies: Int = 0,
    val episodes: List<CatalogEpisode> = emptyList(),
    val writer: List<String> = emptyList(),
    val awards: String = "",
    val country: String = "",
    val status: String = "",
    val releaseInfo: String = "",
    val trailers: List<String> = emptyList(),
) {
    val isSeries: Boolean get() = type.equals("series", ignoreCase = true)
    companion object {
        fun from(json: JSONObject, baseUrl: String?): CatalogTitleDetail {
            val _imdbId = extCleanString(json, "imdbId")
            return CatalogTitleDetail(
                imdbId = _imdbId,
                id = extCleanString(json, "id").ifBlank { if (_imdbId.isNotBlank()) "imdb:$_imdbId" else "" },
                type = extCleanString(json, "type").lowercase(Locale.ROOT).ifBlank { "movie" },
                title = extCleanString(json, "title").ifBlank { _imdbId },
                year = extOptInt(json, "year"),
                rating = extCleanString(json, "rating"),
                runtime = extCleanString(json, "runtime"),
                genres = extStringList(json.optJSONArray("genres")),
                description = extCleanString(json, "description"),
                cast = extStringList(json.optJSONArray("cast")),
                director = extStringList(json.optJSONArray("director")),
                poster = titleArtUrl(extResolveLoopbackUrl(baseUrl, extCleanString(json, "poster")), "poster", _imdbId),
                backdrop = titleArtUrl(extResolveLoopbackUrl(baseUrl, extCleanString(json, "backdrop")), "backdrop", _imdbId),
                source = extCleanString(json, "source"),
                inLibrary = json.optBoolean("inLibrary", false),
                savedLocally = json.optBoolean("savedLocally", false),
                libraryCopies = json.optInt("libraryCopies", 0).coerceAtLeast(0),
                episodes = json.extMapObjArray("episodes") { CatalogEpisode.from(it, baseUrl) },
                writer = extStringList(json.optJSONArray("writer")),
                awards = extCleanString(json, "awards"),
                country = extCleanString(json, "country"),
                status = extCleanString(json, "status"),
                releaseInfo = extCleanString(json, "releaseInfo"),
                trailers = extStringList(json.optJSONArray("trailers")),
            )
        }
    }
}
