package com.peartube.app

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.Locale

internal const val EXTERNAL_KEEP_SECRET = "__KEEP__"

internal fun resolveLoopbackUrl(baseUrl: String?, rawUrl: String): String {
    val clean = rawUrl.trim()
    if (clean.isEmpty()) return ""
    if (clean.startsWith("http://", ignoreCase = true) || clean.startsWith("https://", ignoreCase = true)) {
        return clean
    }
    val base = baseUrl?.trim()?.trimEnd('/').orEmpty()
    if (base.isEmpty()) return clean
    return if (clean.startsWith("/")) "$base$clean" else "$base/$clean"
}

enum class DebridProviderType(val id: String, val label: String) {
    RealDebrid("realdebrid", "Real-Debrid"),
    TorBox("torbox", "TorBox"),
    AllDebrid("alldebrid", "AllDebrid"),
    Premiumize("premiumize", "Premiumize"),
    DebridLink("debridlink", "Debrid-Link"),
    Torrin("torrin", "Torrin"),
    ;

    companion object {
        fun fromId(raw: String): DebridProviderType? =
            entries.firstOrNull { it.id.equals(raw.trim(), ignoreCase = true) }

        fun labelFor(raw: String): String =
            fromId(raw)?.label ?: raw.trim().replaceFirstChar { it.uppercase(Locale.ROOT) }
    }
}

enum class IndexerProviderType(val id: String, val label: String, val urlPlaceholder: String) {
    Stremio("stremio", "Stremio", "https://torrentio.strem.fun/manifest.json"),
    Torznab("torznab", "Torznab", "http://192.168.1.10:9696/1/api"),
    Newznab("newznab", "Newznab", "https://api.nzbgeek.info/api"),
    Zilean("zilean", "Zilean", "https://zilean.example.com"),
    Nyaa("nyaa", "Nyaa", "https://nyaa.si"),
    ;

    companion object {
        fun fromId(raw: String): IndexerProviderType? =
            entries.firstOrNull { it.id.equals(raw.trim(), ignoreCase = true) }

        fun labelFor(raw: String): String =
            fromId(raw)?.label ?: raw.trim().replaceFirstChar { it.uppercase(Locale.ROOT) }
    }
}

val EXTERNAL_MAX_RESOLUTIONS = listOf("2160p", "1080p", "720p", "480p")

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
    val displayName: String get() = name.ifBlank { DebridProviderType.labelFor(type) }

    fun toPatchJson(apiKey: String? = null, clearKey: Boolean = false): JSONObject = JSONObject().apply {
        if (id.isNotBlank()) put("id", id)
        put("type", type.trim().lowercase(Locale.ROOT))
        if (name.isNotBlank()) put("name", name.trim())
        put("enabled", enabled)
        put("priority", priority)
        if (baseUrl.isNotBlank()) put("baseUrl", baseUrl.trim())
        put("autoClearQueue", autoClearQueue)
        when {
            clearKey -> put("clearKey", true)
            !apiKey.isNullOrBlank() -> put("apiKey", apiKey.trim())
            hasApiKey -> put("apiKey", EXTERNAL_KEEP_SECRET)
        }
    }

    companion object {
        fun from(json: JSONObject): ExternalDebridConfig = ExternalDebridConfig(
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
    val displayName: String get() = name.ifBlank { IndexerProviderType.labelFor(type) }

    fun toPatchJson(apiKey: String? = null, clearKey: Boolean = false): JSONObject = JSONObject().apply {
        if (id.isNotBlank()) put("id", id)
        put("type", type.trim().lowercase(Locale.ROOT))
        if (preset.isNotBlank()) put("preset", preset.trim().lowercase(Locale.ROOT))
        if (name.isNotBlank()) put("name", name.trim())
        put("enabled", enabled)
        put("priority", priority)
        if (url.isNotBlank()) put("url", url.trim())
        if (categories.isNotBlank()) put("categories", categories.trim())
        when {
            clearKey -> put("clearKey", true)
            !apiKey.isNullOrBlank() -> put("apiKey", apiKey.trim())
            hasApiKey -> put("apiKey", EXTERNAL_KEEP_SECRET)
        }
    }

    companion object {
        fun from(json: JSONObject): ExternalIndexerConfig = ExternalIndexerConfig(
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

    fun toPatchJson(password: String? = null, clearPassword: Boolean = false): JSONObject = JSONObject().apply {
        if (id.isNotBlank()) put("id", id)
        if (name.isNotBlank()) put("name", name.trim())
        put("enabled", enabled)
        put("host", host.trim())
        put("port", port)
        put("tls", tls)
        if (username.isNotBlank()) put("username", username.trim())
        put("connections", connections.coerceIn(1, 32))
        when {
            clearPassword -> put("clearPassword", true)
            !password.isNullOrBlank() -> put("password", password)
            hasPassword -> put("password", EXTERNAL_KEEP_SECRET)
        }
    }

    companion object {
        fun from(json: JSONObject): ExternalUsenetServerConfig = ExternalUsenetServerConfig(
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

data class ExternalUsenetBridgeConfig(
    val enabled: Boolean = false,
    val type: String = "nzbdav",
    val url: String = "",
    val hasApiKey: Boolean = false,
    val apiKeyPreview: String = "",
) {
    fun toPatchJson(apiKey: String? = null, clearKey: Boolean = false): JSONObject = JSONObject().apply {
        put("enabled", enabled)
        put("type", type.trim().lowercase(Locale.ROOT).ifBlank { "nzbdav" })
        put("url", url.trim())
        when {
            clearKey -> put("clearKey", true)
            !apiKey.isNullOrBlank() -> put("apiKey", apiKey.trim())
            hasApiKey -> put("apiKey", EXTERNAL_KEEP_SECRET)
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
            val arr = json.optJSONArray("servers")
            val servers = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull {
                arr.optJSONObject(it)?.let(ExternalUsenetServerConfig::from)
            }
            return ExternalUsenetConfig(
                servers = servers,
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
    fun clamped(): ExternalTorrentConfig = copy(
        engineUrl = engineUrl.trim(),
        cacheMaxMb = cacheMaxMb.coerceIn(64, 32768),
        maxConnections = maxConnections.coerceIn(8, 256),
        maxUploadKbps = maxUploadKbps.coerceIn(0, 1_000_000),
        seedRatioLimit = (seedRatioLimit.takeIf { it.isFinite() } ?: 1.0).coerceIn(0.0, 100.0),
    )

    fun toPatchJson(): JSONObject {
        val c = clamped()
        return JSONObject()
            .put("enabled", c.enabled)
            .put("engineUrl", c.engineUrl)
            .put("cacheMaxMb", c.cacheMaxMb)
            .put("maxConnections", c.maxConnections)
            .put("seedingEnabled", c.seedingEnabled)
            .put("maxUploadKbps", c.maxUploadKbps)
            .put("seedRatioLimit", c.seedRatioLimit)
            .put("dhtEnabled", c.dhtEnabled)
    }

    companion object {
        fun from(json: JSONObject?): ExternalTorrentConfig {
            if (json == null) return ExternalTorrentConfig()
            val ratio = json.optDouble("seedRatioLimit", 1.0).takeIf { it.isFinite() } ?: 1.0
            return ExternalTorrentConfig(
                enabled = json.optBoolean("enabled", true),
                engineUrl = extCleanString(json, "engineUrl"),
                cacheMaxMb = json.optInt("cacheMaxMb", 512).coerceIn(64, 32768),
                maxConnections = json.optInt("maxConnections", 64).coerceIn(8, 256),
                seedingEnabled = json.optBoolean("seedingEnabled", false),
                maxUploadKbps = json.optInt("maxUploadKbps", 0).coerceIn(0, 1_000_000),
                seedRatioLimit = ratio.coerceIn(0.0, 100.0),
                dhtEnabled = json.optBoolean("dhtEnabled", true),
            )
        }
    }
}

/** Whether the Home Relay keeps a copy of the account, as the engine reports it. */
enum class AccountCopyState(val wire: String) {
    OFF("off"),
    ON("on"),
    REMOVING("removing"),
    ;

    companion object {
        /** Null when the engine is too old to report the state. */
        fun from(json: JSONObject): AccountCopyState? {
            val wire = extCleanString(json, "accountCopy")
            return entries.firstOrNull { it.wire == wire }
        }
    }
}

/** One plain sentence for an error code of `POST /v1/external/account-copy`. */
fun accountCopyErrorText(code: String?): String = when (code) {
    "NO_TOKEN" -> "Add the relay token first."
    "INSECURE_URL" -> "Use a secure (https) address for this relay."
    "RELAY_UNREACHABLE" -> "The relay did not answer. Try again."
    "RELAY_TOO_OLD" -> "Update the relay first."
    "WRONG_RELAY" -> "This is not the relay you set up. Check the address."
    "OTHER_ACCOUNT" -> "This relay already keeps another account."
    "LOCKED" -> "Unlock PearTube first."
    else -> "That did not work. Try again."
}

data class ExternalHomeRelayConfig(
    val enabled: Boolean = false,
    val url: String = "",
    val hasApiToken: Boolean = false,
    val apiTokenPreview: String = "",
    val accountCopy: AccountCopyState? = null,
) {
    fun toPatchJson(apiToken: String? = null, clearToken: Boolean = false): JSONObject = JSONObject().apply {
        put("enabled", enabled)
        put("url", url.trim())
        when {
            clearToken -> put("clearToken", true)
            !apiToken.isNullOrBlank() -> put("apiToken", apiToken.trim())
            hasApiToken -> put("apiToken", EXTERNAL_KEEP_SECRET)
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
                accountCopy = AccountCopyState.from(json),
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
    fun toPatchJson(): JSONObject = JSONObject()
        .put("maxResolution", maxResolution.ifBlank { "2160p" })
        .put("preferCached", preferCached)
        .put("preferHdr", preferHdr)
        .put("preferRemux", preferRemux)
        .put("maxSizeGb", maxSizeGb)
        .put("minSizeMb", minSizeMb)
        .put("excludeCam", excludeCam)
        .put("exclude3d", exclude3d)
        .put("preferredTerms", JSONArray(preferredTerms))
        .put("excludedTerms", JSONArray(excludedTerms))

    companion object {
        fun from(json: JSONObject?): ExternalRankingConfig {
            if (json == null) return ExternalRankingConfig()
            return ExternalRankingConfig(
                maxResolution = extCleanString(json, "maxResolution").ifBlank { "2160p" },
                preferCached = json.optBoolean("preferCached", true),
                preferHdr = json.optBoolean("preferHdr", true),
                preferRemux = json.optBoolean("preferRemux", false),
                maxSizeGb = json.optDouble("maxSizeGb", 0.0).takeIf { it.isFinite() } ?: 0.0,
                minSizeMb = json.optDouble("minSizeMb", 0.0).takeIf { it.isFinite() } ?: 0.0,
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
            val enabled = json.optBoolean("enabled", false)
            val resolvedMode = extCleanString(json, "mode")
                .ifBlank { if (enabled) "embedded" else "disabled" }
            return ExternalTorrentCapability(
                available = json.optBoolean("available", false),
                mode = resolvedMode,
                enabled = enabled,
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
            val torrentCap = ExternalTorrentCapability.from(json.optJSONObject("torrent"))
            val torrentAvailable = if (json.has("torrentAvailable") && !json.isNull("torrentAvailable")) {
                json.optBoolean("torrentAvailable", torrentCap.available)
            } else {
                torrentCap.available
            }
            val torrentMode = extCleanString(json, "torrentMode").ifBlank { torrentCap.mode }
            return ExternalCapabilities(
                debridCount = json.optInt("debridCount", 0),
                indexerCount = json.optInt("indexerCount", 0),
                usenetReady = json.optBoolean("usenetReady", false),
                torrent = torrentCap,
                torrentAvailable = torrentAvailable,
                torrentMode = torrentMode,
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
            val debridArr = json.optJSONArray("debrid")
            val debrid = if (debridArr == null) emptyList() else (0 until debridArr.length()).mapNotNull {
                debridArr.optJSONObject(it)?.let(ExternalDebridConfig::from)
            }
            val indexerArr = json.optJSONArray("indexers")
            val indexers = if (indexerArr == null) emptyList() else (0 until indexerArr.length()).mapNotNull {
                indexerArr.optJSONObject(it)?.let(ExternalIndexerConfig::from)
            }
            return ExternalStreamingConfig(
                version = json.optInt("version", 1),
                allowExternalOverClearnet = json.optBoolean("allowExternalOverClearnet", false),
                shareMagnetIndex = json.optBoolean("shareMagnetIndex", true),
                hasTmdbApiKey = json.optBoolean("hasTmdbApiKey", false),
                tmdbApiKeyPreview = extCleanString(json, "tmdbApiKeyPreview"),
                debrid = debrid,
                indexers = indexers,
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
            val ok = json.optBoolean("ok", true)
            val detail = extCleanString(json, "detail")
                .ifBlank { extCleanString(json, "message") }
                .ifBlank { extCleanString(json, "error") }
                .ifBlank { if (ok) "Connection succeeded" else "Connection failed" }
            return ExternalTestResult(ok = ok, detail = detail)
        }
    }
}

data class ExternalScorePart(
    val label: String,
    val points: Int,
) {
    companion object {
        fun from(json: JSONObject): ExternalScorePart = ExternalScorePart(
            label = extCleanString(json, "label"),
            points = json.optInt("points", 0),
        )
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
    val isP2pMagnet: Boolean
        get() = sourceKind.equals("p2p-magnet", ignoreCase = true) ||
            indexers.any { it.equals("PearTube P2P", ignoreCase = true) }

    companion object {
        fun from(json: JSONObject): ExternalCandidate {
            val parsed = json.optJSONObject("parsed")
            val breakdownArr = json.optJSONArray("scoreBreakdown")
            val breakdown = if (breakdownArr == null) emptyList() else (0 until breakdownArr.length()).mapNotNull {
                breakdownArr.optJSONObject(it)?.let(ExternalScorePart::from)
            }
            val parsedBadges = extStringList(parsed?.optJSONArray("badges"))
            val badges = extStringList(json.optJSONArray("badges")).ifEmpty { parsedBadges }
            val fromCachedProviders = extStringList(json.optJSONArray("cachedProviders"))
            val fromCachedBy = extStringList(json.optJSONArray("cachedBy"))
            val mergedCached = (fromCachedProviders + fromCachedBy).distinct()
            val rejected = json.optBoolean("rejected", false)
            val playable = if (json.has("playable") && !json.isNull("playable")) {
                json.optBoolean("playable", !rejected)
            } else {
                !rejected
            }
            val resolution = extCleanString(json, "resolution")
                .ifBlank { extCleanString(parsed, "resolution") }
            val quality = extCleanString(json, "quality")
                .ifBlank { resolution }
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
                playable = playable,
                cached = json.optBoolean("cached", false),
                cachedProviders = mergedCached,
                cachedBy = mergedCached,
                indexers = extStringList(json.optJSONArray("indexers")),
                trackers = extStringList(json.optJSONArray("trackers")),
                badges = badges,
                score = json.optInt("score", 0),
                rejected = rejected,
                rejectedReason = extCleanString(json, "rejectedReason"),
                scoreBreakdown = breakdown,
                resolution = resolution,
                quality = quality,
                hdr = extCleanString(parsed, "hdr"),
                source = extCleanString(parsed, "source"),
                codec = extCleanString(parsed, "codec"),
                audio = extCleanString(parsed, "audio"),
                channels = extCleanString(parsed, "channels"),
            )
        }
    }
}

data class ExternalIndexerError(
    val indexer: String = "",
    val message: String = "",
) {
    companion object {
        fun from(json: JSONObject): ExternalIndexerError = ExternalIndexerError(
            indexer = extCleanString(json, "indexer")
                .ifBlank { extCleanString(json, "name") }
                .ifBlank { extCleanString(json, "source") },
            message = extCleanString(json, "error")
                .ifBlank { extCleanString(json, "message") },
        )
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
        fun from(json: JSONObject): ExternalGlobalHit = ExternalGlobalHit(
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
            val libArr = json.optJSONArray("library")
            val library = if (libArr == null) emptyList() else (0 until libArr.length()).mapNotNull {
                libArr.optJSONObject(it)?.let { obj -> parseSafeEntry(obj, baseUrl) }
            }
            val globArr = json.optJSONArray("global")
            val global = if (globArr == null) emptyList() else (0 until globArr.length()).mapNotNull {
                globArr.optJSONObject(it)?.let(ExternalGlobalHit::from)
            }
            return ExternalPearTubeHits(library = library, global = global)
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
            val candArr = json.optJSONArray("candidates")
            val candidates = if (candArr == null) emptyList() else (0 until candArr.length()).mapNotNull {
                candArr.optJSONObject(it)?.let(ExternalCandidate::from)
            }
            val errArr = json.optJSONArray("errors")
            val errors = if (errArr == null) emptyList() else (0 until errArr.length()).mapNotNull {
                errArr.optJSONObject(it)?.let(ExternalIndexerError::from)
            }
            val parsedPearTube = ExternalPearTubeHits.from(json.optJSONObject("peartube"), baseUrl)
            val peartube = if (!parsedPearTube.isEmpty) {
                parsedPearTube
            } else {
                val hitsArr = json.optJSONArray("peartubeHits")
                if (hitsArr == null || hitsArr.length() == 0) {
                    parsedPearTube
                } else {
                    val lib = mutableListOf<Entry>()
                    val glob = mutableListOf<ExternalGlobalHit>()
                    for (i in 0 until hitsArr.length()) {
                        val obj = hitsArr.optJSONObject(i) ?: continue
                        val kind = extCleanString(obj, "sourceKind").lowercase(Locale.ROOT)
                        when {
                            kind == "peartube-global" || (kind != "peartube-library" && extCleanString(obj, "streamUrl").isEmpty() && extCleanString(obj, "magnetUrl").isNotEmpty()) -> {
                                glob += ExternalGlobalHit.from(obj)
                            }
                            else -> {
                                parseSafeEntry(obj, baseUrl)?.let { lib += it }
                            }
                        }
                    }
                    ExternalPearTubeHits(library = lib, global = glob)
                }
            }
            val rawCounts = json.optJSONObject("counts")
            val counts = if (rawCounts != null) {
                ExternalSearchCounts.from(rawCounts)
            } else {
                ExternalSearchCounts(
                    peartube = peartube.totalCount,
                    p2pMagnets = candidates.count { it.isP2pMagnet },
                    externalIndexers = candidates.count { !it.isP2pMagnet },
                )
            }
            return ExternalSearchResult(
                id = extCleanString(json, "id"),
                imdbId = extCleanString(json, "imdbId"),
                type = extCleanString(json, "type").ifBlank { "movie" },
                season = extOptInt(json, "season"),
                episode = extOptInt(json, "episode"),
                query = extCleanString(json, "query"),
                peartube = peartube,
                candidates = candidates,
                counts = counts,
                errors = errors,
                warnings = extStringList(json.optJSONArray("warnings")),
                homeRelayConfigured = json.optBoolean("homeRelayConfigured", false),
            )
        }
    }
}

private fun directHttpUrlOrBlank(raw: String): String {
    val clean = raw.trim()
    return if (clean.startsWith("https://", ignoreCase = true) || clean.startsWith("http://", ignoreCase = true)) {
        clean
    } else {
        ""
    }
}

data class ExternalPlayResult(
    val mode: String,
    val kind: String = "",
    val source: String = "",
    val entry: Entry? = null,
    val streamUrl: String = "",
    val directUrl: String = "",
    val token: String = "",
    val streamToken: String = "",
    val filename: String = "",
    val sizeBytes: Long = 0L,
    val provider: String = "",
    val candidate: ExternalCandidate? = null,
    val candidates: List<ExternalCandidate> = emptyList(),
    val errors: List<ExternalIndexerError> = emptyList(),
    val cached: Boolean = false,
    val canSaveToPearTube: Boolean = false,
    val canSave: Boolean = false,
    val homeRelayConfigured: Boolean = false,
) {
    val isPearTube: Boolean
        get() = mode.equals("peartube", ignoreCase = true) || kind.equals("peartube", ignoreCase = true)
    val isExternal: Boolean
        get() = !isPearTube && (mode.equals("external", ignoreCase = true) || kind.equals("stream", ignoreCase = true))
    val playbackUrl: String
        get() = directHttpUrlOrBlank(directUrl).ifBlank { streamUrl.trim() }

    companion object {
        fun from(json: JSONObject, baseUrl: String?): ExternalPlayResult {
            val entry = json.optJSONObject("entry")?.let { parseSafeEntry(it, baseUrl) }
            val rawStream = extCleanString(json, "streamUrl").ifBlank { entry?.streamUrl.orEmpty() }
            val resolvedStream = resolveLoopbackUrl(baseUrl, rawStream)
            val resolvedDirect = directHttpUrlOrBlank(extCleanString(json, "directUrl"))
            val candidate = json.optJSONObject("candidate")?.let(ExternalCandidate::from)
            val candArr = json.optJSONArray("candidates")
            val candidates = if (candArr == null) emptyList() else (0 until candArr.length()).mapNotNull {
                candArr.optJSONObject(it)?.let(ExternalCandidate::from)
            }
            val errArr = json.optJSONArray("errors")
            val errors = if (errArr == null) emptyList() else (0 until errArr.length()).mapNotNull {
                errArr.optJSONObject(it)?.let(ExternalIndexerError::from)
            }
            val rawKind = extCleanString(json, "kind").lowercase(Locale.ROOT)
            val rawMode = extCleanString(json, "mode").lowercase(Locale.ROOT)
            val resolvedMode = when {
                rawMode.isNotBlank() -> rawMode
                rawKind == "peartube" -> "peartube"
                else -> "external"
            }
            val resolvedKind = rawKind.ifBlank { if (resolvedMode == "peartube") "peartube" else "stream" }
            val rawToken = extCleanString(json, "token")
            val rawStreamToken = extCleanString(json, "streamToken")
            val resolvedToken = rawToken.ifBlank { rawStreamToken }
            val resolvedStreamToken = rawStreamToken.ifBlank { rawToken }
            val resolvedCanSave = if (json.has("canSaveToPearTube") && !json.isNull("canSaveToPearTube")) {
                json.optBoolean("canSaveToPearTube", false)
            } else {
                json.optBoolean("canSave", false)
            }
            val resolvedCached = if (json.has("cached") && !json.isNull("cached")) {
                json.optBoolean("cached", false)
            } else {
                candidate?.cached == true
            }
            return ExternalPlayResult(
                mode = resolvedMode,
                kind = resolvedKind,
                source = extCleanString(json, "source"),
                entry = entry?.copy(streamUrl = resolveLoopbackUrl(baseUrl, entry.streamUrl)),
                streamUrl = resolvedStream,
                directUrl = resolvedDirect,
                token = resolvedToken,
                streamToken = resolvedStreamToken,
                filename = extCleanString(json, "filename"),
                sizeBytes = json.optLong("sizeBytes", 0L).coerceAtLeast(0L),
                provider = extCleanString(json, "provider"),
                candidate = candidate,
                candidates = candidates,
                errors = errors,
                cached = resolvedCached,
                canSaveToPearTube = resolvedCanSave,
                canSave = resolvedCanSave,
                homeRelayConfigured = json.optBoolean("homeRelayConfigured", false),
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
            val jobObj = json.optJSONObject("job")
            return ExternalSaveResult(
                target = extCleanString(json, "target").ifBlank { "local" },
                id = extCleanString(json, "id"),
                title = extCleanString(json, "title"),
                job = jobObj?.let(AcquireJob::from),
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

    fun toCinemaDiscoverItem(): CinemaDiscoverItem = CinemaDiscoverItem(
        imdbId = imdbId,
        kind = if (isSeries) "series" else "movie",
        title = title,
        year = year?.toString().orEmpty(),
        rating = rating,
        runtime = runtime,
        genres = genres,
        description = description,
        posterUrl = poster,
        backdropUrl = backdrop,
        cast = emptyList(),
    )

    companion object {
        fun from(json: JSONObject, baseUrl: String?): CatalogBrowseItem {
            val imdbId = extCleanString(json, "imdbId")
            val rawId = extCleanString(json, "id").ifBlank { if (imdbId.isNotBlank()) "imdb:$imdbId" else "" }
            return CatalogBrowseItem(
                imdbId = imdbId,
                id = rawId,
                type = extCleanString(json, "type").lowercase(Locale.ROOT).ifBlank { "movie" },
                title = extCleanString(json, "title").ifBlank { imdbId },
                year = extOptInt(json, "year"),
                rating = extCleanString(json, "rating"),
                runtime = extCleanString(json, "runtime"),
                genres = extStringList(json.optJSONArray("genres")),
                description = extCleanString(json, "description"),
                poster = resolveLoopbackUrl(baseUrl, extCleanString(json, "poster")),
                backdrop = resolveLoopbackUrl(baseUrl, extCleanString(json, "backdrop")),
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
    /** Similar engine only: the list is not final (series lookup pending, sources degraded). */
    val provisional: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject, baseUrl: String?): CatalogBrowseResult {
            val arr = json.optJSONArray("items")
            val items = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull {
                arr.optJSONObject(it)?.let { obj -> CatalogBrowseItem.from(obj, baseUrl) }
            }
            return CatalogBrowseResult(
                items = items,
                source = extCleanString(json, "source"),
                note = extCleanString(json, "note").takeIf { it.isNotEmpty() },
                error = extCleanString(json, "error").takeIf { it.isNotEmpty() },
                provisional = json.optBoolean("provisional", false),
            )
        }
    }
}

/** What one catalog search found, movies and series asked together: the titles, or why there are none. */
data class CatalogSearchOutcome(
    val movies: List<CatalogBrowseItem>,
    val series: List<CatalogBrowseItem>,
    val error: String?,
    val note: String?,
    /** A half still waiting for its answer; its list is empty only because nothing came yet. */
    val moviesPending: Boolean = false,
    val seriesPending: Boolean = false,
    /** A half still waiting inside its limit: the search shows as running. */
    val searching: Boolean = false,
)

/**
 * How long a catalog search half may take before the screen says it got no answer, with a Retry. The search keeps
 * listening after it: a later answer still shows.
 */
const val CATALOG_SEARCH_LIMIT_MS = 15_000L

/**
 * Over HTTP, how long a catalog search socket may stay silent before the read gives up. A backstop for a dead
 * connection, far past the on-screen limit so a slow answer is never cut off. In-process HRPC has no such read limit.
 */
const val CATALOG_SEARCH_READ_TIMEOUT_MS = 120_000

/**
 * The movie and series requests of the latest catalog search, kept in [scope] so they outlive the search that
 * started them. Asking again for the same query, as Retry does, reuses a request still running or one that
 * answered; only a failed or provisional answer is asked again. A new query cancels the old query's requests.
 */
class CatalogSearchRequests(
    private val scope: CoroutineScope,
    private val fetch: suspend (type: String, query: String) -> Result<CatalogBrowseResult>,
) {
    private class Half(val answer: Deferred<Result<CatalogBrowseResult>>) {
        @Volatile var reusable = true
    }

    private var query = ""
    private val halves = HashMap<String, Half>()

    @Synchronized
    fun answer(query: String, type: String): Deferred<Result<CatalogBrowseResult>> {
        if (query != this.query) clear(query)
        halves[type]?.takeIf { it.reusable && !it.answer.isCancelled }?.let { return it.answer }
        lateinit var half: Half
        val answer = scope.async(Dispatchers.IO, start = CoroutineStart.LAZY) {
            fetch(type, query).also { result ->
                if (result.getOrNull()?.provisional != false) half.reusable = false
            }
        }
        half = Half(answer)
        halves[type] = half
        answer.start()
        return answer
    }

    @Synchronized
    fun clear(query: String = "") {
        halves.values.forEach { it.answer.cancel() }
        halves.clear()
        this.query = query
    }
}

/** The catalog search failure shown when a half got no answer within its limit. */
const val CATALOG_SEARCH_NO_ANSWER = "Movies and shows search got no answer. Check the connection and retry."

/**
 * Listens for the movie and series answers to [query] from [requests] and calls [publish] after each change, so
 * the half that answers first shows without waiting for the other; `done` is true once both answered. A half
 * still silent after [limitMs] publishes [CATALOG_SEARCH_NO_ANSWER] while the search keeps listening: its
 * answer, when it comes, replaces the message. Leaving this function never cancels the requests.
 */
suspend fun searchCatalogProgressively(
    requests: CatalogSearchRequests,
    query: String,
    limitMs: Long = CATALOG_SEARCH_LIMIT_MS,
    publish: (outcome: CatalogSearchOutcome, done: Boolean) -> Unit,
) = coroutineScope {
    // (isSeries, answer); a null answer means the half passed its limit and is still being waited for.
    val events = Channel<Pair<Boolean, Result<CatalogBrowseResult>?>>(4)
    for (isSeries in listOf(false, true)) {
        val answer = requests.answer(query, if (isSeries) "series" else "movie")
        launch {
            val early = withTimeoutOrNull(limitMs) { answer.await() }
            if (early == null) {
                events.send(isSeries to null)
                events.send(isSeries to answer.await())
            } else {
                events.send(isSeries to early)
            }
        }
    }
    var movies: Result<CatalogBrowseResult>? = null
    var series: Result<CatalogBrowseResult>? = null
    var moviesLate = false
    var seriesLate = false
    while (movies == null || series == null) {
        val (isSeries, answer) = events.receive()
        when {
            answer == null && isSeries -> seriesLate = true
            answer == null -> moviesLate = true
            isSeries -> series = answer
            else -> movies = answer
        }
        publish(catalogSearchOutcome(movies, series, moviesLate, seriesLate), movies != null && series != null)
    }
}

/**
 * Reads the movie and series answers of one catalog search, either still pending (null); an error or note counts
 * only when no answer so far found anything.
 */
fun catalogSearchOutcome(
    movies: Result<CatalogBrowseResult>?,
    series: Result<CatalogBrowseResult>?,
    moviesLate: Boolean = false,
    seriesLate: Boolean = false,
): CatalogSearchOutcome {
    val movieResult = movies?.getOrNull()
    val seriesResult = series?.getOrNull()
    val movieItems = movieResult?.items.orEmpty()
    val seriesItems = seriesResult?.items.orEmpty()
    val empty = movieItems.isEmpty() && seriesItems.isEmpty()
    return CatalogSearchOutcome(
        movies = movieItems,
        series = seriesItems,
        error = if (!empty) null else movies?.exceptionOrNull()?.message
            ?: series?.exceptionOrNull()?.message
            ?: movieResult?.error?.takeIf { it.isNotBlank() }
            ?: seriesResult?.error?.takeIf { it.isNotBlank() }
            ?: CATALOG_SEARCH_NO_ANSWER.takeIf { (movies == null && moviesLate) || (series == null && seriesLate) },
        note = if (!empty) null else movieResult?.note?.takeIf { it.isNotBlank() }
            ?: seriesResult?.note?.takeIf { it.isNotBlank() },
        moviesPending = movies == null,
        seriesPending = series == null,
        searching = (movies == null && !moviesLate) || (series == null && !seriesLate),
    )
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
) {
    val codeLabel: String get() = "S%02dE%02d".format(Locale.ROOT, season, episode)

    companion object {
        fun from(json: JSONObject, baseUrl: String?): CatalogEpisode {
            val season = json.optInt("season", 1)
            val episode = json.optInt("episode", 1)
            return CatalogEpisode(
                id = extCleanString(json, "id"),
                season = season,
                episode = episode,
                title = extCleanString(json, "title").ifBlank { "Episode $episode" },
                overview = extCleanString(json, "overview"),
                released = extCleanString(json, "released"),
                thumbnail = resolveLoopbackUrl(baseUrl, extCleanString(json, "thumbnail")),
                inLibrary = json.optBoolean("inLibrary", false),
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
) {
    val isSeries: Boolean get() = type.equals("series", ignoreCase = true)

    companion object {
        fun from(json: JSONObject, baseUrl: String?): CatalogTitleDetail {
            val imdbId = extCleanString(json, "imdbId")
            val rawId = extCleanString(json, "id").ifBlank { if (imdbId.isNotBlank()) "imdb:$imdbId" else "" }
            val epArr = json.optJSONArray("episodes")
            val episodes = if (epArr == null) emptyList() else (0 until epArr.length()).mapNotNull {
                epArr.optJSONObject(it)?.let { obj -> CatalogEpisode.from(obj, baseUrl) }
            }
            return CatalogTitleDetail(
                imdbId = imdbId,
                id = rawId,
                type = extCleanString(json, "type").lowercase(Locale.ROOT).ifBlank { "movie" },
                title = extCleanString(json, "title").ifBlank { imdbId },
                year = extOptInt(json, "year"),
                rating = extCleanString(json, "rating"),
                runtime = extCleanString(json, "runtime"),
                genres = extStringList(json.optJSONArray("genres")),
                description = extCleanString(json, "description"),
                cast = extStringList(json.optJSONArray("cast")),
                director = extStringList(json.optJSONArray("director")),
                // The catalog links P2P art as `/v1/art/<hash>`; the title route keeps that hash and adds a fallback.
                poster = titleArtUrl(resolveLoopbackUrl(baseUrl, extCleanString(json, "poster")), "poster", imdbId),
                backdrop = titleArtUrl(resolveLoopbackUrl(baseUrl, extCleanString(json, "backdrop")), "backdrop", imdbId),
                source = extCleanString(json, "source"),
                inLibrary = json.optBoolean("inLibrary", false),
                savedLocally = json.optBoolean("savedLocally", false),
                libraryCopies = json.optInt("libraryCopies", 0).coerceAtLeast(0),
                episodes = episodes,
            )
        }
    }
}

suspend fun LoopbackApi.getExternalConfig(): Result<ExternalStreamingConfig> = requestJson(
    method = "GET",
    path = "/v1/external/config",
    readTimeoutMs = 10_000,
).mapCatching { ExternalStreamingConfig.from(it) }

suspend fun LoopbackApi.updateExternalConfig(patch: JSONObject): Result<ExternalStreamingConfig> = requestJson(
    method = "PUT",
    path = "/v1/external/config",
    body = patch,
    readTimeoutMs = 15_000,
).mapCatching { ExternalStreamingConfig.from(it) }

suspend fun LoopbackApi.testExternalTarget(
    kind: String,
    id: String? = null,
    config: JSONObject? = null,
): Result<ExternalTestResult> {
    val payload = JSONObject().put("kind", kind.trim()).apply {
        id?.trim()?.takeIf { it.isNotEmpty() }?.let { put("id", it) }
        if (config != null) put("config", config)
    }
    return requestJson(
        method = "POST",
        path = "/v1/external/test",
        body = payload,
        readTimeoutMs = 20_000,
    ).mapCatching { ExternalTestResult.from(it) }
}

/** Asks the engine to start or stop the account copy. Returns the state that the engine reports. */
suspend fun LoopbackApi.setAccountCopy(enabled: Boolean): Result<AccountCopyState> = requestJson(
    method = "POST",
    path = "/v1/external/account-copy",
    body = JSONObject().put("enabled", enabled),
    readTimeoutMs = 30_000,
).mapCatching { AccountCopyState.from(it) ?: throw LoopbackApiException("Unknown account copy state.") }

suspend fun LoopbackApi.searchExternalStreams(
    id: String = "",
    imdbId: String = "",
    type: String = "movie",
    title: String = "",
    year: Int? = null,
    season: Int? = null,
    episode: Int? = null,
    query: String = "",
): Result<ExternalSearchResult> {
    val payload = JSONObject().apply {
        if (id.isNotBlank()) put("id", id.trim())
        if (imdbId.isNotBlank()) put("imdbId", imdbId.trim())
        if (type.isNotBlank()) put("type", type.trim().lowercase(Locale.ROOT))
        if (title.isNotBlank()) put("title", title.trim())
        if (year != null && year > 0) put("year", year)
        if (season != null && season >= 0) put("season", season)
        if (episode != null && episode >= 1) put("episode", episode)
        if (query.isNotBlank()) put("query", query.trim())
    }
    val base = baseUrl()
    return requestJson(
        method = "POST",
        path = "/v1/external/search",
        body = payload,
        readTimeoutMs = 25_000,
    ).mapCatching { ExternalSearchResult.from(it, base) }
}

private fun buildExternalPlayPayload(
    id: String,
    imdbId: String,
    type: String,
    title: String,
    year: Int?,
    season: Int?,
    episode: Int?,
    query: String,
    preferExternal: Boolean,
    candidateId: String?,
): JSONObject = JSONObject().apply {
    if (id.isNotBlank()) put("id", id.trim())
    if (imdbId.isNotBlank()) put("imdbId", imdbId.trim())
    if (type.isNotBlank()) put("type", type.trim().lowercase(Locale.ROOT))
    if (title.isNotBlank()) put("title", title.trim())
    if (year != null && year > 0) put("year", year)
    if (season != null && season >= 0) put("season", season)
    if (episode != null && episode >= 1) put("episode", episode)
    if (query.isNotBlank()) put("query", query.trim())
    if (preferExternal) put("preferExternal", true)
    candidateId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("candidateId", it) }
}

suspend fun LoopbackApi.playExternalTitle(
    id: String = "",
    imdbId: String = "",
    type: String = "movie",
    title: String = "",
    year: Int? = null,
    season: Int? = null,
    episode: Int? = null,
    query: String = "",
    preferExternal: Boolean = false,
    candidateId: String? = null,
): Result<ExternalPlayResult> {
    val payload = buildExternalPlayPayload(
        id = id,
        imdbId = imdbId,
        type = type,
        title = title,
        year = year,
        season = season,
        episode = episode,
        query = query,
        preferExternal = preferExternal,
        candidateId = candidateId,
    )
    val base = baseUrl()
    return requestJson(
        method = "POST",
        path = "/v1/external/play",
        body = payload,
        readTimeoutMs = 35_000,
    ).mapCatching { ExternalPlayResult.from(it, base) }
}

suspend fun LoopbackApi.prewarmExternalTitle(
    id: String = "",
    imdbId: String = "",
    type: String = "movie",
    title: String = "",
    year: Int? = null,
    season: Int? = null,
    episode: Int? = null,
    query: String = "",
    preferExternal: Boolean = false,
    candidateId: String? = null,
): Result<JSONObject> {
    val payload = buildExternalPlayPayload(
        id = id,
        imdbId = imdbId,
        type = type,
        title = title,
        year = year,
        season = season,
        episode = episode,
        query = query,
        preferExternal = preferExternal,
        candidateId = candidateId,
    )
    return requestJson(
        method = "POST",
        path = "/v1/external/prewarm",
        body = payload,
        readTimeoutMs = 25_000,
    )
}

data class ExternalRefreshResult(
    val ok: Boolean = false,
    val refreshed: Boolean = false,
    val token: String = "",
    val streamUrl: String = "",
    val directUrl: String = "",
    val provider: String = "",
) {
    val playbackUrl: String
        get() = directHttpUrlOrBlank(directUrl).ifBlank { streamUrl.trim() }

    companion object {
        fun from(json: JSONObject, baseUrl: String?): ExternalRefreshResult {
            val rawStream = extCleanString(json, "streamUrl")
            return ExternalRefreshResult(
                ok = json.optBoolean("ok", false),
                refreshed = json.optBoolean("refreshed", false),
                token = extCleanString(json, "token"),
                streamUrl = resolveLoopbackUrl(baseUrl, rawStream),
                directUrl = directHttpUrlOrBlank(extCleanString(json, "directUrl")),
                provider = extCleanString(json, "provider"),
            )
        }
    }
}

suspend fun LoopbackApi.resolveExternalCandidate(
    candidateId: String,
    avoidProvider: String = "",
): Result<ExternalPlayResult> {
    val cleanId = candidateId.trim()
    if (cleanId.isEmpty()) {
        return Result.failure(LoopbackApiException("Candidate id is required."))
    }
    val base = baseUrl()
    val body = JSONObject().put("candidateId", cleanId)
    val cleanAvoid = avoidProvider.trim()
    if (cleanAvoid.isNotEmpty()) {
        body.put("avoidProvider", cleanAvoid)
    }
    return requestJson(
        method = "POST",
        path = "/v1/external/resolve",
        body = body,
        readTimeoutMs = 30_000,
    ).mapCatching { ExternalPlayResult.from(it, base) }
}

suspend fun LoopbackApi.refreshExternalStream(token: String): Result<ExternalRefreshResult> {
    val cleanToken = token.trim()
    if (cleanToken.isEmpty()) {
        return Result.failure(LoopbackApiException("Stream token is required."))
    }
    val base = baseUrl()
    return requestJson(
        method = "POST",
        path = "/v1/external/refresh",
        body = JSONObject().put("token", cleanToken),
        readTimeoutMs = 20_000,
    ).mapCatching { ExternalRefreshResult.from(it, base) }
}

suspend fun LoopbackApi.saveExternalStream(
    token: String? = null,
    candidateId: String? = null,
    url: String? = null,
    id: String = "",
    title: String = "",
    year: Int? = null,
    target: String? = null,
    isPrivate: Boolean = false,
): Result<ExternalSaveResult> {
    val payload = JSONObject().apply {
        token?.trim()?.takeIf { it.isNotEmpty() }?.let { put("token", it) }
        candidateId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("candidateId", it) }
        url?.trim()?.takeIf { it.isNotEmpty() }?.let { put("url", it) }
        if (id.isNotBlank()) put("id", id.trim())
        if (title.isNotBlank()) put("title", title.trim())
        if (year != null && year > 0) put("year", year)
        target?.trim()?.takeIf { it.isNotEmpty() }?.let { put("target", it.lowercase(Locale.ROOT)) }
        if (isPrivate) put("private", true)
    }
    return requestJson(
        method = "POST",
        path = "/v1/external/save",
        body = payload,
        readTimeoutMs = 30_000,
    ).mapCatching { ExternalSaveResult.from(it) }
}

suspend fun LoopbackApi.browseCatalog(
    type: String = "movie",
    list: String = "top",
    genre: String = "",
    query: String = "",
    skip: Int = 0,
    readTimeoutMs: Int = 15_000,
): Result<CatalogBrowseResult> {
    val params = buildList {
        val cleanType = if (type.equals("series", ignoreCase = true)) "series" else "movie"
        add("type=${URLEncoder.encode(cleanType, "UTF-8")}")
        val cleanList = list.trim().ifBlank { "top" }
        add("list=${URLEncoder.encode(cleanList, "UTF-8")}")
        val cleanGenre = genre.trim()
        if (cleanGenre.isNotEmpty()) add("genre=${URLEncoder.encode(cleanGenre, "UTF-8")}")
        val cleanQuery = query.trim()
        if (cleanQuery.isNotEmpty()) add("q=${URLEncoder.encode(cleanQuery, "UTF-8")}")
        if (skip > 0) add("skip=$skip")
    }
    val base = baseUrl()
    val json = requestJson(
        method = "GET",
        path = "/v1/catalog/browse?${params.joinToString("&")}",
        readTimeoutMs = readTimeoutMs,
    ).getOrElse { return Result.failure(it) }
    return withContext(Dispatchers.Default) {
        try {
            Result.success(CatalogBrowseResult.from(json, base))
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            Result.failure(e)
        }
    }
}

suspend fun LoopbackApi.getSimilarCatalog(
    imdbId: String,
    type: String = "",
    skip: Int = 0,
    limit: Int = 24,
): Result<CatalogBrowseResult> {
    val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
    if (cleanImdb.isEmpty()) {
        return Result.failure(LoopbackApiException("IMDb id is required."))
    }
    val encodedId = URLEncoder.encode(cleanImdb, "UTF-8").replace("+", "%20")
    val params = buildList {
        val cleanType = type.trim().lowercase(Locale.ROOT)
        if (cleanType == "series" || cleanType == "movie") {
            add("type=$cleanType")
        }
        if (skip > 0) add("skip=$skip")
        if (limit > 0 && limit != 24) add("limit=$limit")
    }
    val querySuffix = if (params.isNotEmpty()) "?${params.joinToString("&")}" else ""
    val base = baseUrl()
    val json = requestJson(
        method = "GET",
        path = "/v1/catalog/similar/$encodedId$querySuffix",
        readTimeoutMs = 20_000,
    ).getOrElse { return Result.failure(it) }
    return withContext(Dispatchers.Default) {
        try {
            Result.success(CatalogBrowseResult.from(json, base))
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            Result.failure(e)
        }
    }
}

suspend fun LoopbackApi.getCatalogTitle(
    imdbId: String,
    type: String = "",
): Result<CatalogTitleDetail> {
    val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
    if (cleanImdb.isEmpty()) {
        return Result.failure(LoopbackApiException("IMDb id is required."))
    }
    val encodedId = URLEncoder.encode(cleanImdb, "UTF-8").replace("+", "%20")
    val querySuffix = type.trim().takeIf { it.isNotEmpty() }?.let {
        "?type=${URLEncoder.encode(it.lowercase(Locale.ROOT), "UTF-8")}"
    }.orEmpty()
    val base = baseUrl()
    val json = requestJson(
        method = "GET",
        path = "/v1/catalog/title/$encodedId$querySuffix",
        readTimeoutMs = 15_000,
    ).getOrElse { return Result.failure(it) }
    return withContext(Dispatchers.Default) {
        try {
            Result.success(CatalogTitleDetail.from(json, base))
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            Result.failure(e)
        }
    }
}

private val SEGMENTS_IMDB_RE = Regex("^tt\\d{5,12}$", RegexOption.IGNORE_CASE)
internal const val SEGMENTS_HRPC_TIMEOUT_MS = 9_500
internal const val SEGMENTS_OUTER_TIMEOUT_MS = 10_000L

/**
 * Fetches IntroDB / P2P skip segments for an episode or movie via `/v1/meta/segments` (`meta.segments`).
 * Fails open returning null on invalid parameters, timeout, or transport errors so playback never blocks.
 */
suspend fun LoopbackApi.fetchSegments(
    imdbId: String,
    season: Int? = null,
    episode: Int? = null,
    isMovie: Boolean = false,
): MediaSegments? {
    val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim().lowercase(Locale.ROOT)
    if (!SEGMENTS_IMDB_RE.matches(cleanImdb)) return null
    val query = if (isMovie) {
        "imdbId=${URLEncoder.encode(cleanImdb, "UTF-8")}&isMovie=1"
    } else {
        if (season == null || episode == null || season < 1 || episode < 1) return null
        "imdbId=${URLEncoder.encode(cleanImdb, "UTF-8")}&season=$season&episode=$episode"
    }
    return try {
        withTimeoutOrNull(SEGMENTS_OUTER_TIMEOUT_MS) {
            requestJson(
                method = "GET",
                path = "/v1/meta/segments?$query",
                readTimeoutMs = SEGMENTS_HRPC_TIMEOUT_MS,
            ).getOrNull()?.let(MediaSegments::fromJson)
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }
}

private fun parseSafeEntry(json: JSONObject, baseUrl: String?): Entry? {
    val key = extCleanString(json, "key")
    val id = extCleanString(json, "id")
    val title = extCleanString(json, "title")
    val streamUrl = resolveLoopbackUrl(baseUrl, extCleanString(json, "streamUrl"))
    if (key.isEmpty() && streamUrl.isEmpty()) return null
    val effectiveKey = key.ifEmpty { id.ifEmpty { streamUrl } }
    return Entry(
        key = effectiveKey,
        id = id.ifEmpty { effectiveKey },
        title = title.ifEmpty { id.ifEmpty { "Video" } },
        size = json.optLong("size", 0L).coerceAtLeast(0L),
        sha256 = extCleanString(json, "sha256"),
        local = json.optBoolean("local", false),
        cachedBytes = json.optLong("cachedBytes", 0L).coerceAtLeast(0L),
        pinned = json.optBoolean("pinned", false),
        isPrivate = json.optBoolean("private", false),
        epoch = json.optLong("epoch", 0L),
        locked = json.optBoolean("locked", false),
        streamUrl = streamUrl,
        magnetUrl = extCleanString(json, "magnetUrl"),
        downloadUrl = extCleanString(json, "downloadUrl").takeIf { it.isNotEmpty() },
        source = extCleanString(json, "source"),
        sourceKind = extCleanString(json, "sourceKind"),
        season = extOptInt(json, "season"),
        episode = extOptInt(json, "episode"),
        seriesKey = extCleanString(json, "seriesKey"),
        baseTitle = extCleanString(json, "baseTitle").ifBlank { title },
        year = extCleanString(json, "year").takeIf { it.isNotEmpty() },
        music = MusicMeta.from(json.optJSONObject("music")),
        playable = if (json.has("playable") && !json.isNull("playable")) json.optBoolean("playable", false) else null,
        seeders = json.optInt("seeders", 0),
        swarmState = extCleanString(json, "swarmState").ifBlank { "idle" },
        healthOpen = json.optBoolean("open", false),
    )
}

private fun extCleanString(json: JSONObject?, key: String): String {
    if (json == null || !json.has(key) || json.isNull(key)) return ""
    return json.optString(key).trim()
}

private fun extOptInt(json: JSONObject?, key: String): Int? {
    if (json == null || !json.has(key) || json.isNull(key)) return null
    return when (val raw = json.opt(key)) {
        is Number -> raw.toInt()
        is String -> raw.trim().toIntOrNull()
        else -> null
    }
}

private fun extStringList(arr: JSONArray?): List<String> {
    if (arr == null || arr.length() == 0) return emptyList()
    val out = ArrayList<String>(arr.length())
    for (i in 0 until arr.length()) {
        if (arr.isNull(i)) continue
        val s = arr.optString(i).trim()
        if (s.isNotEmpty()) out += s
    }
    return out
}
