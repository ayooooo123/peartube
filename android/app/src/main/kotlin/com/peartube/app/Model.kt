package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import com.peartube.shared.formatBytes
import java.util.Locale

data class SourceSpec(
    val key: String,
    val kind: String = "channel",
    val alias: String = "",
) {
    fun toJson(): JSONObject = JSONObject()
        .put("key", key)
        .put("kind", kind)
        .apply { if (alias.isNotEmpty()) put("alias", alias) }

    companion object {
        fun from(json: JSONObject) = SourceSpec(
            key = json.optString("key").lowercase(),
            kind = json.optString("kind", "channel"),
            alias = json.optString("alias"),
        )
    }
}

/** Smallest volunteer cache cap in GB. 0 means unlimited. */
const val MIN_CACHE_MAX_GB = 5

fun clampCacheMaxGb(gb: Int): Int = if (gb in 1 until MIN_CACHE_MAX_GB) MIN_CACHE_MAX_GB else gb

/**
 * Whether "Make my library available" starts ON for a new install.
 *
 * DECIDED for v0.5.1: OFF. The risk is asymmetric - a wrong ON is a privacy leak, a wrong OFF is only a slower
 * network - so a new install shares nothing until the user opts in. This constant is the only place the choice
 * lives: the switch in the Storage sheet reads it and writes the saved value.
 *
 * Flip to ON in the next release once a test PROVES that private and vaulted entries are never served. Do not
 * change engine behaviour to match either value; the constant only records the choice.
 */
const val MAKE_MY_LIBRARY_AVAILABLE_DEFAULT = false

data class Settings(
    val tracker: String = "",
    val mnemonic: String = "",
    val sources: List<SourceSpec> = emptyList(),
    val relayThrough: List<String> = emptyList(),
    val bootstrap: List<String> = emptyList(),
    val lanDiscovery: Boolean = true,
    val privateRouting: Boolean = false,
    val cacheMaxGb: Int = 10,
    val makeLibraryAvailable: Boolean = MAKE_MY_LIBRARY_AVAILABLE_DEFAULT,
    val metaSources: List<String> = emptyList(),
    val p2pOnlyMetadata: Boolean = false,
    val seedFullMetadata: Boolean = false,
) {
    val hasSources: Boolean get() = tracker.isNotEmpty() || mnemonic.isNotEmpty() || sources.isNotEmpty()

    fun withSource(spec: SourceSpec): Settings {
        if (tracker == spec.key) return this
        val clean = spec.copy(kind = "channel")
        val updated = sources.filterNot { it.key == clean.key } + clean
        return copy(sources = updated)
    }

    fun withoutMnemonic(): Settings = if (mnemonic.isEmpty()) this else copy(mnemonic = "")

    /**
     * Strips personal/secret fields (`mnemonic`, `sources`, `relayThrough`, `bootstrap`) before
     * persisting `settings.json` on disk once the vault is configured, keeping only hardware-local
     * knobs (`tracker`, `lanDiscovery`, `privateRouting`, `cacheMaxGb`).
     */
    fun forDisk(vaultConfigured: Boolean): Settings = if (vaultConfigured) {
        copy(
            mnemonic = "",
            sources = emptyList(),
            relayThrough = emptyList(),
            bootstrap = emptyList(),
        )
    } else {
        this
    }

    fun toJson(): JSONObject = JSONObject()
        .put("tracker", tracker)
        .apply { if (mnemonic.isNotEmpty()) put("mnemonic", mnemonic) }
        .put("sources", JSONArray().apply { sources.forEach { put(it.toJson()) } })
        .put("relayThrough", JSONArray(relayThrough))
        .put("bootstrap", JSONArray(bootstrap))
        .put("lanDiscovery", lanDiscovery)
        .put("privateRouting", privateRouting)
        .put("cacheMaxGb", cacheMaxGb)
        .put("makeLibraryAvailable", makeLibraryAvailable)
        .put("metaSources", JSONArray(metaSources))
        .put("p2pOnlyMetadata", p2pOnlyMetadata)
        .put("seedFullMetadata", seedFullMetadata)

    fun save(dir: File) {
        dir.mkdirs()
        val tmp = File(dir, "settings.json.tmp")
        tmp.writeText(toJson().toString(2))
        if (!tmp.renameTo(File(dir, "settings.json"))) throw IOException("Cannot save settings.json")
    }

    companion object {
        fun fromJson(json: JSONObject): Settings {
            val srcArr = json.optJSONArray("sources")
            val parsedSources = if (srcArr == null) emptyList() else List(srcArr.length()) { SourceSpec.from(srcArr.getJSONObject(it)) }
            val metaArr = json.optJSONArray("metaSources")
            val parsedMetaSources = if (metaArr == null) {
                emptyList()
            } else {
                List(metaArr.length()) { idx ->
                    when (val item = metaArr.opt(idx)) {
                        is JSONObject -> item.optString("uri").ifBlank { item.optString("key") }
                        is String -> item
                        else -> ""
                    }.trim()
                }.filter { it.isNotEmpty() }
            }
            return Settings(
                tracker = json.optString("tracker"),
                mnemonic = json.optString("mnemonic"),
                sources = parsedSources,
                relayThrough = json.optJSONArray("relayThrough").strings(),
                bootstrap = json.optJSONArray("bootstrap").strings(),
                lanDiscovery = json.optBoolean("lanDiscovery", true),
                privateRouting = json.optBoolean("privateRouting"),
                cacheMaxGb = clampCacheMaxGb(json.optInt("cacheMaxGb", 10)),
                makeLibraryAvailable = json.optBoolean("makeLibraryAvailable", MAKE_MY_LIBRARY_AVAILABLE_DEFAULT),
                metaSources = parsedMetaSources,
                p2pOnlyMetadata = json.optBoolean("p2pOnlyMetadata", false),
                seedFullMetadata = json.optBoolean("seedFullMetadata", false),
            )
        }

        fun load(dir: File): Settings = try {
            val file = File(dir, "settings.json")
            if (!file.exists()) Settings()
            else fromJson(JSONObject(file.readText()))
        } catch (_: Exception) {
            Settings()
        }

        fun scrubMnemonic(dir: File): Settings {
            val loaded = load(dir)
            val clean = loaded.withoutMnemonic()
            if (clean != loaded) clean.save(dir)
            return clean
        }
    }
}
data class RouteTraffic(
    val peers: Long = 0,
    val rxBytes: Long = 0,
    val txBytes: Long = 0,
    val downBps: Long = 0,
    val upBps: Long = 0,
) {
    companion object {
        val Zero = RouteTraffic()

        fun from(json: JSONObject?) = if (json == null) Zero else RouteTraffic(
            peers = json.optLong("peers"),
            rxBytes = json.optLong("rxBytes"),
            txBytes = json.optLong("txBytes"),
            downBps = json.optLong("downBps"),
            upBps = json.optLong("upBps"),
        )
    }
}

data class TrafficRoutes(
    val privateRoute: RouteTraffic = RouteTraffic.Zero,
    val publicRoute: RouteTraffic = RouteTraffic.Zero,
    val lan: RouteTraffic = RouteTraffic.Zero,
) {
    val totalPeers: Long get() = lan.peers + publicRoute.peers + privateRoute.peers

    companion object {
        val Empty = TrafficRoutes()

        fun from(json: JSONObject?) = if (json == null) Empty else TrafficRoutes(
            privateRoute = RouteTraffic.from(json.optJSONObject("private")),
            publicRoute = RouteTraffic.from(json.optJSONObject("public")),
            lan = RouteTraffic.from(json.optJSONObject("lan")),
        )
    }
}

data class NetworkHistory(
    val down: List<Long> = emptyList(),
    val up: List<Long> = emptyList(),
) {
    fun append(downBps: Long, upBps: Long, maxSamples: Int = 40): NetworkHistory {
        val nextDown = (down + downBps.coerceAtLeast(0L)).takeLast(maxSamples)
        val nextUp = (up + upBps.coerceAtLeast(0L)).takeLast(maxSamples)
        return NetworkHistory(down = nextDown, up = nextUp)
    }
}

data class SourceInfo(
    val key: String,
    val kind: String,
    val alias: String = "",
    val primary: Boolean = false,
    val writable: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject) = SourceInfo(
            key = json.optString("key"),
            kind = json.optString("kind", "channel"),
            alias = json.optString("alias"),
            primary = json.optBoolean("primary"),
            writable = json.optBoolean("writable"),
        )
    }
}

data class DiscoveredSource(
    val key: String,
    val kind: String,
    val title: String,
    val via: String = "",
) {
    companion object {
        fun from(json: JSONObject) = DiscoveredSource(
            key = json.optString("key"),
            kind = json.optString("kind", "channel"),
            title = json.optString("title"),
            via = json.optString("via"),
        )
    }
}

data class Reciprocity(
    val tier: String = "peer",
    val seededBytes: Long = 0,
    val contributingPeers: Long = 0,
    val ratio: Double = 0.0,
    val inflightMax: Long = 128,
) {
    companion object {
        fun from(json: JSONObject?) = if (json == null) Reciprocity() else Reciprocity(
            tier = json.optString("tier", "peer"),
            seededBytes = json.optLong("seededBytes"),
            contributingPeers = json.optLong("contributingPeers"),
            ratio = json.optDouble("ratio", 0.0),
            inflightMax = json.optLong("inflightMax", 128),
        )
    }
}

data class Status(
    val tracker: String,
    val channel: String = "",
    val writer: String,
    val writable: Boolean = false,
    val guest: Boolean = false,
    val blobs: String,
    val blobBytes: Long,
    val cachedBytes: Long = 0,
    val pinnedBytes: Long = 0,
    val cacheMaxBytes: Long = 0,
    val peers: Long,
    val lanPeers: Long,
    val downBps: Long = 0,
    val upBps: Long = 0,
    val rxBytes: Long = 0,
    val txBytes: Long = 0,
    val routes: TrafficRoutes,
    val inflightBlocks: Long = 0,
    val rtt: Long = 0,
    val retransmits: Long = 0,
    val lan: String?,
    val apiUrl: String? = null,
    val storageDir: String = "",
    val sources: List<SourceInfo> = emptyList(),
    val discoveredSources: List<DiscoveredSource> = emptyList(),
    val reciprocity: Reciprocity = Reciprocity(),
) {
    companion object {
        fun from(json: JSONObject): Status {
            val srcArr = json.optJSONArray("sources")
            val discArr = json.optJSONArray("discoveredSources")
            return Status(
                tracker = json.optString("tracker"),
                channel = json.optString("channel"),
                writer = json.optString("writer"),
                writable = json.optBoolean("writable"),
                guest = json.optBoolean("guest", false),
                blobs = json.optString("blobs"),
                blobBytes = json.optLong("blobBytes"),
                cachedBytes = json.optLong("cachedBytes"),
                pinnedBytes = json.optLong("pinnedBytes"),
                cacheMaxBytes = json.optLong("cacheMaxBytes"),
                peers = json.optLong("peers"),
                lanPeers = json.optLong("lanPeers"),
                downBps = json.optLong("downBps"),
                upBps = json.optLong("upBps"),
                rxBytes = json.optLong("rxBytes"),
                txBytes = json.optLong("txBytes"),
                routes = TrafficRoutes.from(json.optJSONObject("routes")),
                inflightBlocks = json.optLong("inflightBlocks"),
                rtt = json.optLong("rtt"),
                retransmits = json.optLong("retransmits"),
                lan = json.optString("lan").takeUnless { json.isNull("lan") || it.isEmpty() },
                apiUrl = json.optString("apiUrl").takeUnless { json.isNull("apiUrl") || it.isEmpty() },
                storageDir = json.optString("storageDir").trim(),
                sources = if (srcArr == null) emptyList() else List(srcArr.length()) { SourceInfo.from(srcArr.getJSONObject(it)) },
                discoveredSources = if (discArr == null) emptyList() else List(discArr.length()) { DiscoveredSource.from(discArr.getJSONObject(it)) },
                reciprocity = Reciprocity.from(json.optJSONObject("reciprocity")),
            )
        }
    }
}

data class StorageDirUsage(
    val name: String,
    val bytes: Long,
    val files: Int,
    val active: Boolean = false,
)

data class StorageCoreBucket(
    val count: Int = 0,
    val nonEmptyCount: Int = 0,
    val unavailableCount: Int = 0,
    val localBytes: Long = 0L,
    val signedBytes: Long = 0L,
) {
    companion object {
        fun from(json: JSONObject?): StorageCoreBucket {
            if (json == null) return StorageCoreBucket()
            return StorageCoreBucket(
                count = json.optInt("count", 0),
                nonEmptyCount = json.optInt("nonEmptyCount", 0),
                unavailableCount = json.optInt("unavailableCount", 0),
                localBytes = json.optLong("localBytes", 0L),
                signedBytes = json.optLong("signedBytes", 0L),
            )
        }
    }
}

/**
 * A file on this phone that no loaded channel lists. [title] is null when nothing on this device names it. [link]
 * opens it, and is null for a private file. The link names the whole file: it stays out of [StorageBreakdown.rawJson].
 */
data class UnlistedFile(
    val title: String?,
    val size: Long,
    val localBytes: Long,
    val lastUsedAt: Long,
    val link: String?,
) {
    companion object {
        fun from(json: JSONObject): UnlistedFile = UnlistedFile(
            title = json.optString("title").takeUnless { json.isNull("title") || it.isBlank() },
            size = json.optLong("size", 0L),
            localBytes = json.optLong("localBytes", 0L),
            lastUsedAt = json.optLong("lastUsedAt", 0L),
            link = json.optString("link").takeUnless { json.isNull("link") || it.isBlank() },
        )
    }
}

data class StorageBreakdown(
    val activeStorageFolder: String = "",
    val corestoreDiskBytes: Long = 0L,
    val blobFileBytes: Long = 0L,
    val blobFileCount: Int = 0,
    val sstBytes: Long = 0L,
    val walBytes: Long = 0L,
    val rocksdbLiveBytes: Long? = null,
    val rocksdbDeadEstimateBytes: Long? = null,
    val totalCores: Int = 0,
    val unavailableCount: Int = 0,
    val owned: StorageCoreBucket = StorageCoreBucket(),
    val kept: StorageCoreBucket = StorageCoreBucket(),
    val pinned: StorageCoreBucket = StorageCoreBucket(),
    val pinnedBytes: Long = 0L,
    val cachedCatalog: StorageCoreBucket = StorageCoreBucket(),
    val cachedLruUnindexed: StorageCoreBucket = StorageCoreBucket(),
    val channelOrSystem: StorageCoreBucket = StorageCoreBucket(),
    val unclassified: StorageCoreBucket = StorageCoreBucket(),
    val trackersDirs: List<StorageDirUsage> = emptyList(),
    val storageSubdirs: List<StorageDirUsage> = emptyList(),
    val androidDirs: List<StorageDirUsage> = emptyList(),
    val rawJson: String = "{}",
    val unlistedFiles: List<UnlistedFile> = emptyList(),
) {
    companion object {
        private fun parseDirs(arr: JSONArray?): List<StorageDirUsage> {
            if (arr == null) return emptyList()
            return List(arr.length()) { idx ->
                val obj = arr.getJSONObject(idx)
                StorageDirUsage(
                    name = obj.optString("name"),
                    bytes = obj.optLong("bytes", 0L),
                    files = obj.optInt("files", 0),
                    active = obj.optBoolean("active", false),
                )
            }
        }

        fun from(json: JSONObject, androidDirs: List<StorageDirUsage> = emptyList()): StorageBreakdown {
            val db = json.optJSONObject("db")
            val rocksdb = json.optJSONObject("rocksdb")
            val summary = json.optJSONObject("summary")
            val cores = json.optJSONObject("cores")
            val dbAvailable = db?.optBoolean("available", true) ?: false
            val liveBytes = if (summary != null && !summary.isNull("rocksdbLiveBytes")) {
                summary.optLong("rocksdbLiveBytes", 0L)
            } else {
                null
            }
            val deadBytes = if (summary != null && !summary.isNull("rocksdbDeadEstimateBytes")) {
                summary.optLong("rocksdbDeadEstimateBytes", 0L)
            } else {
                null
            }
            val combined = JSONObject(json.toString())
            val androidArr = JSONArray()
            for (d in androidDirs) {
                androidArr.put(JSONObject().put("name", d.name).put("bytes", d.bytes).put("files", d.files))
            }
            combined.put("androidDirs", androidArr)
            val corestoreDiskBytes = if (dbAvailable) {
                db?.optLong("totalBytes", 0L) ?: 0L
            } else {
                summary?.optLong("corestoreDiskBytes", rocksdb?.optLong("diskBytes", 0L) ?: 0L) ?: 0L
            }
            val blobFileBytes = if (dbAvailable) {
                db?.optLong("blobFileBytes", 0L) ?: 0L
            } else {
                summary?.optLong("blobFileBytes", rocksdb?.optLong("blobBytes", 0L) ?: 0L) ?: 0L
            }
            val sstBytes = if (dbAvailable) {
                db?.optLong("sstBytes", 0L) ?: 0L
            } else {
                rocksdb?.optLong("sstBytes", 0L) ?: 0L
            }
            return StorageBreakdown(
                activeStorageFolder = json.optString("activeStorageFolder"),
                corestoreDiskBytes = corestoreDiskBytes,
                blobFileBytes = blobFileBytes,
                blobFileCount = if (dbAvailable) db?.optInt("blobFileCount", 0) ?: 0 else 0,
                sstBytes = sstBytes,
                walBytes = if (dbAvailable) db?.optLong("walBytes", 0L) ?: 0L else 0L,
                rocksdbLiveBytes = liveBytes,
                rocksdbDeadEstimateBytes = deadBytes,
                totalCores = cores?.optInt("total", 0) ?: 0,
                unavailableCount = cores?.optInt("unavailableCount", 0) ?: 0,
                owned = StorageCoreBucket.from(cores?.optJSONObject("owned")),
                kept = StorageCoreBucket.from(cores?.optJSONObject("kept")),
                pinned = StorageCoreBucket.from(cores?.optJSONObject("pinned")),
                pinnedBytes = summary?.optLong("pinnedBytes", 0L) ?: 0L,
                cachedCatalog = StorageCoreBucket.from(cores?.optJSONObject("cachedCatalog")),
                cachedLruUnindexed = StorageCoreBucket.from(cores?.optJSONObject("cachedLruUnindexed")),
                channelOrSystem = StorageCoreBucket.from(cores?.optJSONObject("channelOrSystem")),
                unclassified = StorageCoreBucket.from(cores?.optJSONObject("unclassified")),
                trackersDirs = parseDirs(json.optJSONArray("trackersDirs")),
                storageSubdirs = parseDirs(json.optJSONArray("storageSubdirs")),
                androidDirs = androidDirs,
                rawJson = combined.toString(2),
            )
        }
    }
}

data class MusicMeta(
    val title: String? = null,
    val artist: String? = null,
    val mbid: String? = null,
    val dzAlbum: String? = null,
) {
    companion object {
        fun from(json: JSONObject?): MusicMeta? {
            if (json == null) return null
            val title = json.optString("title").takeUnless { json.isNull("title") || it.isEmpty() }
            val artist = json.optString("artist").takeUnless { json.isNull("artist") || it.isEmpty() }
            val mbid = json.optString("mbid").takeUnless { json.isNull("mbid") || it.isEmpty() }
            val dzAlbum = json.optString("dzAlbum").takeUnless { json.isNull("dzAlbum") || it.isEmpty() }
            return if (title == null && artist == null && mbid == null && dzAlbum == null) {
                null
            } else {
                MusicMeta(title = title, artist = artist, mbid = mbid, dzAlbum = dzAlbum)
            }
        }
    }
}

data class Entry(
    val key: String,
    val id: String,
    val title: String,
    val size: Long,
    val sha256: String,
    val local: Boolean,
    val cachedBytes: Long = 0,
    val pinned: Boolean = false,
    val isPrivate: Boolean = false,
    val epoch: Long = 0,
    val locked: Boolean = false,
    val streamUrl: String,
    val magnetUrl: String = "",
    val downloadUrl: String? = null,
    val source: String = "",
    val sourceKind: String = "",
    val season: Int? = null,
    val episode: Int? = null,
    val seriesKey: String = "",
    val baseTitle: String = "",
    val year: String? = null,
    val music: MusicMeta? = null,
    // Live swarm availability from /v1/entries. `playable` is null on older engines that never emit it;
    // `swarmState` is 'settled', 'discovering' (a lookup runs, see `lookupRuns`) or 'idle' (none runs). An absent
    // field or an unknown value reads like 'idle': it claims nothing and keeps the structural playability rules.
    val playable: Boolean? = null,
    val seeders: Int = 0,
    val swarmState: String = "idle",
    val healthOpen: Boolean = false,
    /** Bytes of other copies of this file held here, and the entry's share of the disk total when that differs. */
    val copyBytes: Long = 0,
    val listedBytes: Long? = null,
) {
    val isEpisode: Boolean get() = season != null && episode != null
    val episodeLabel: String get() = if (season != null && episode != null) "S%02dE%02d".format(Locale.ROOT, season, episode) else "Movie"
    val seasonLabel: String? get() = if (season != null) "S%02d".format(Locale.ROOT, season) else null

    companion object {
        fun from(json: JSONObject) = Entry(
            key = json.getString("key"),
            id = json.getString("id"),
            title = json.getString("title"),
            size = json.optLong("size"),
            sha256 = json.optString("sha256"),
            local = json.optBoolean("local"),
            cachedBytes = json.optLong("cachedBytes"),
            pinned = json.optBoolean("pinned"),
            isPrivate = json.optBoolean("private"),
            epoch = json.optLong("epoch"),
            locked = json.optBoolean("locked"),
            streamUrl = json.getString("streamUrl"),
            magnetUrl = json.optString("magnetUrl"),
            downloadUrl = json.optString("downloadUrl").takeIf { it.isNotEmpty() },
            source = json.optString("source"),
            sourceKind = json.optString("sourceKind"),
            season = if (json.isNull("season")) null else json.optInt("season"),
            episode = if (json.isNull("episode")) null else json.optInt("episode"),
            seriesKey = json.optString("seriesKey"),
            baseTitle = json.optString("baseTitle", json.getString("title")),
            year = if (json.isNull("year")) null else json.optString("year").takeIf { it.isNotEmpty() },
            music = MusicMeta.from(json.optJSONObject("music")),
            playable = if (json.has("playable") && !json.isNull("playable")) json.optBoolean("playable", false) else null,
            seeders = json.optInt("seeders", 0),
            swarmState = json.optString("swarmState", "idle"),
            healthOpen = json.optBoolean("open", false),
            copyBytes = json.optLong("copyBytes"),
            listedBytes = if (json.has("listedBytes") && !json.isNull("listedBytes")) json.optLong("listedBytes") else null,
        )
    }
}

/** A library entry the user asked to keep on this device. `localBytes` is what is held now, `size` the whole file. */
data class PinnedItem(
    val key: String,
    val id: String,
    val title: String,
    val size: Long,
    val localBytes: Long,
    val at: Long,
) {
    companion object {
        fun from(json: JSONObject) = PinnedItem(
            key = json.optString("key"),
            id = json.optString("id"),
            title = json.optString("title"),
            size = json.optLong("size", 0L),
            localBytes = json.optLong("localBytes", 0L),
            at = json.optLong("at", 0L),
        )
    }
}

/** Pins whose file is still downloading to this device. */
internal fun downloadingPins(pins: List<PinnedItem>): List<PinnedItem> =
    pins.filter { it.size > 0L && it.localBytes < it.size }

/** Mirror downloads and the subset with a complete copy in the library on this device. */
data class StagedCopies(
    val files: Int,
    val bytes: Long,
    val copyBytes: Long,
    val droppedBytes: Long,
) {
    companion object {
        fun from(json: JSONObject) = StagedCopies(
            files = json.optInt("files", 0),
            bytes = json.optLong("bytes", 0L),
            copyBytes = json.optLong("copyBytes", 0L),
            droppedBytes = json.optLong("droppedBytes", 0L),
        )
    }
}


data class WriterInfo(
    val key: String,
    val role: String = "writer",
    val alias: String = "",
    val selfDevice: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject) = WriterInfo(
            key = json.optString("key"),
            role = json.optString("role", "writer"),
            alias = json.optString("alias"),
            selfDevice = json.optBoolean("self"),
        )
    }
}

data class IdentityInfo(
    val channel: String = "",
    val writer: String = "",
    val role: String? = null,
    val writable: Boolean = false,
    val mnemonicSet: Boolean = false,
    val vaultConfigured: Boolean = false,
    val vaultLocked: Boolean = false,
    val mnemonic: String = "",
    val writers: List<WriterInfo> = emptyList(),
    val epoch: Long = 1L,
    val accessUri: String = "",
) {
    companion object {
        fun from(json: JSONObject): IdentityInfo {
            val arr = json.optJSONArray("writers")
            return IdentityInfo(
                channel = json.optString("channel"),
                writer = json.optString("writer"),
                role = json.optString("role").takeUnless { json.isNull("role") || it.isEmpty() },
                writable = json.optBoolean("writable"),
                mnemonicSet = json.optBoolean("mnemonicSet"),
                vaultConfigured = json.optBoolean("vaultConfigured"),
                vaultLocked = json.optBoolean("vaultLocked"),
                mnemonic = json.optString("mnemonic"),
                writers = if (arr == null) emptyList() else List(arr.length()) { WriterInfo.from(arr.getJSONObject(it)) },
                epoch = json.optLong("epoch", 1L),
                accessUri = json.optString("accessUri"),
            )
        }
    }
}

data class VaultSlotInfo(
    val id: String,
    val kind: String,
    val label: String = "",
    val createdAt: Long = 0L,
    val kdf: String = "",
    val salt: String? = null,
    val iterations: Int? = null,
    val credentialId: String? = null,
    val rpId: String? = null,
) {
    companion object {
        fun from(json: JSONObject) = VaultSlotInfo(
            id = json.optString("id"),
            kind = json.optString("kind"),
            label = json.optString("label"),
            createdAt = json.optLong("createdAt"),
            kdf = json.optString("kdf"),
            salt = json.optString("salt").takeUnless { json.isNull("salt") || it.isEmpty() },
            iterations = if (json.has("iterations") && !json.isNull("iterations")) json.optInt("iterations") else null,
            credentialId = json.optString("credentialId").takeUnless { json.isNull("credentialId") || it.isEmpty() },
            rpId = json.optString("rpId").takeUnless { json.isNull("rpId") || it.isEmpty() },
        )
    }
}

data class VaultStatus(
    val configured: Boolean = false,
    val locked: Boolean = false,
    val channelKey: String = "",
    val ownerPublicKey: String = "",
    val sealPublicKey: String = "",
    val slots: List<VaultSlotInfo> = emptyList(),
    val pendingCount: Int = 0,
) {
    companion object {
        fun from(json: JSONObject?): VaultStatus {
            if (json == null) return VaultStatus()
            val slotsArr = json.optJSONArray("slots")
            return VaultStatus(
                configured = json.optBoolean("configured"),
                locked = json.optBoolean("locked"),
                channelKey = json.optString("channelKey"),
                ownerPublicKey = json.optString("ownerPublicKey"),
                sealPublicKey = json.optString("sealPublicKey"),
                slots = if (slotsArr == null) emptyList() else List(slotsArr.length()) {
                    VaultSlotInfo.from(slotsArr.getJSONObject(it))
                },
                pendingCount = json.optInt("pendingCount"),
            )
        }
    }
}

data class VaultSetupResult(
    val vmkHex: String = "",
    val status: VaultStatus = VaultStatus(),
) {
    companion object {
        fun from(json: JSONObject?): VaultSetupResult {
            if (json == null) return VaultSetupResult()
            return VaultSetupResult(
                vmkHex = json.optString("vmkHex"),
                status = VaultStatus.from(json.optJSONObject("status") ?: json),
            )
        }
    }
}

data class VaultUnlockResult(
    val status: VaultStatus = VaultStatus(),
    val pending: List<JSONObject> = emptyList(),
) {
    companion object {
        fun from(json: JSONObject?): VaultUnlockResult {
            if (json == null) return VaultUnlockResult()
            val arr = json.optJSONArray("pending")
            val pendingList = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
            return VaultUnlockResult(
                status = VaultStatus.from(json.optJSONObject("status") ?: json),
                pending = pendingList,
            )
        }
    }
}

data class AccountSyncStatus(
    val open: Boolean = false,
    val writable: Boolean = false,
    val blindMirror: Boolean = false,
    val accountKey: String = "",
    val authenticatedPeers: Int = 0,
    val recordCount: Int = 0,
    val lastSyncAt: Long = 0L,
) {
    companion object {
        fun from(json: JSONObject?): AccountSyncStatus {
            if (json == null) return AccountSyncStatus()
            val peers = if (json.has("authenticatedPeers") && !json.isNull("authenticatedPeers")) {
                json.optInt("authenticatedPeers", 0)
            } else {
                json.optInt("peers", 0)
            }
            return AccountSyncStatus(
                open = json.optBoolean("open", false),
                writable = json.optBoolean("writable", false),
                blindMirror = json.optBoolean("blindMirror", false),
                accountKey = json.optString("accountKey"),
                authenticatedPeers = peers.coerceAtLeast(0),
                recordCount = json.optInt("recordCount", 0).coerceAtLeast(0),
                lastSyncAt = json.optLong("lastSyncAt", 0L).coerceAtLeast(0L),
            )
        }
    }
}

data class AccountMusicState(
    val trackKey: String = "",
    val queueKeys: List<String> = emptyList(),
    val order: List<Int> = emptyList(),
    val index: Int = 0,
    val positionMs: Long = 0L,
    val sourceLabel: String = "",
    val shuffle: Boolean = false,
    val repeatMode: String = "off",
    val pausedForVideo: Boolean = false,
    val finished: Boolean = false,
    val updatedAt: Long = 0L,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("trackKey", trackKey)
        .put("queueKeys", JSONArray(queueKeys))
        .put("order", JSONArray(order))
        .put("index", index)
        .put("positionMs", positionMs)
        .put("sourceLabel", sourceLabel)
        .put("shuffle", shuffle)
        .put("repeatMode", repeatMode)
        .put("pausedForVideo", pausedForVideo)
        .put("finished", finished)
        .put("updatedAt", updatedAt)

    companion object {
        fun from(json: JSONObject?): AccountMusicState? {
            if (json == null) return null
            val trackKey = json.optString("trackKey")
            val queueKeys = json.optJSONArray("queueKeys").strings()
            val finished = json.optBoolean("finished", false)
            if (trackKey.isBlank() && queueKeys.isEmpty() && !finished) return null
            val orderArr = json.optJSONArray("order")
            val parsedOrder = if (orderArr == null) {
                emptyList()
            } else {
                (0 until orderArr.length()).mapNotNull { idx ->
                    val n = orderArr.optInt(idx, -1)
                    n.takeIf { it >= 0 }
                }
            }
            val rawRepeat = json.optString("repeatMode").trim().lowercase(Locale.ROOT)
            val repeatMode = when (rawRepeat) {
                "all", "one" -> rawRepeat
                else -> "off"
            }
            return AccountMusicState(
                trackKey = trackKey,
                queueKeys = queueKeys,
                order = parsedOrder,
                index = json.optInt("index", 0).coerceAtLeast(0),
                positionMs = json.optLong("positionMs", 0L).coerceAtLeast(0L),
                sourceLabel = json.optString("sourceLabel"),
                shuffle = json.optBoolean("shuffle", false),
                repeatMode = repeatMode,
                pausedForVideo = json.optBoolean("pausedForVideo", false),
                finished = finished,
                updatedAt = json.optLong("updatedAt", 0L).coerceAtLeast(0L),
            )
        }
    }
}

data class AccountAccessKey(
    val channel: String,
    val epoch: Long,
    val key: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("channel", channel)
        .put("epoch", epoch)
        .put("key", key)

    companion object {
        fun from(json: JSONObject?): AccountAccessKey? {
            if (json == null) return null
            val channel = json.optString("channel").trim().lowercase(Locale.ROOT)
            val key = json.optString("key").trim().lowercase(Locale.ROOT)
            val epoch = json.optLong("epoch", 0L)
            if (channel.isEmpty() || key.isEmpty() || epoch < 1L) return null
            return AccountAccessKey(channel = channel, epoch = epoch, key = key)
        }
    }
}

data class AccountSoulseekConfig(
    val username: String = "",
    val password: String = "",
    val server: String = "",
    val sharePublicMusic: Boolean = false,
    val updatedAt: Long = 0L,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("username", username)
        .put("password", password)
        .put("server", server)
        .put("sharePublicMusic", sharePublicMusic)
        .apply { if (updatedAt > 0L) put("updatedAt", updatedAt) }

    companion object {
        fun from(json: JSONObject?): AccountSoulseekConfig? {
            if (json == null) return null
            val username = json.optString("username").trim()
            val password = json.optString("password")
            val server = json.optString("server").trim()
            val share = json.optBoolean("sharePublicMusic", false)
            if (username.isEmpty() && password.isEmpty() && server.isEmpty() && !share) return null
            return AccountSoulseekConfig(
                username = username,
                password = password,
                server = server,
                sharePublicMusic = share,
                updatedAt = json.optLong("updatedAt", 0L).coerceAtLeast(0L),
            )
        }
    }
}

data class AccountNetworkPrefs(
    val privateRouting: Boolean = false,
    val relayThrough: List<String> = emptyList(),
    val bootstrap: List<String> = emptyList(),
    val updatedAt: Long = 0L,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("privateRouting", privateRouting)
        .put("relayThrough", JSONArray(relayThrough))
        .put("bootstrap", JSONArray(bootstrap))
        .apply { if (updatedAt > 0L) put("updatedAt", updatedAt) }

    companion object {
        fun from(json: JSONObject?): AccountNetworkPrefs? {
            if (json == null) return null
            return AccountNetworkPrefs(
                privateRouting = json.optBoolean("privateRouting", false),
                relayThrough = json.optJSONArray("relayThrough").strings(),
                bootstrap = json.optJSONArray("bootstrap").strings(),
                updatedAt = json.optLong("updatedAt", 0L).coerceAtLeast(0L),
            )
        }
    }
}

data class AccountState(
    val sources: List<SourceSpec> = emptyList(),
    val metaSources: List<String> = emptyList(),
    val watchHistory: Map<String, WatchProgress> = emptyMap(),
    val musicState: AccountMusicState? = null,
    val discoverCreators: List<DiscoverCreator> = emptyList(),
    val accessKeys: Map<String, AccountAccessKey> = emptyMap(),
    val soulseek: AccountSoulseekConfig? = null,
    val visitedShelves: List<VisitedShelf> = emptyList(),
    val networkPrefs: AccountNetworkPrefs? = null,
    val albumArt: Map<String, JSONObject> = emptyMap(),
) {
    companion object {
        fun from(json: JSONObject?): AccountState {
            if (json == null) return AccountState()

            val srcArr = json.optJSONArray("sources")
            val parsedSources = if (srcArr == null) {
                emptyList()
            } else {
                (0 until srcArr.length()).mapNotNull { idx ->
                    srcArr.optJSONObject(idx)?.let(SourceSpec::from)?.takeIf { it.key.isNotBlank() }
                }
            }

            val metaArr = json.optJSONArray("metaSources")
            val parsedMetaSources = if (metaArr == null) {
                emptyList()
            } else {
                (0 until metaArr.length()).mapNotNull { idx ->
                    when (val item = metaArr.opt(idx)) {
                        is JSONObject -> item.optString("uri").ifBlank { item.optString("key") }
                        is String -> item
                        else -> ""
                    }.trim().takeIf { it.isNotEmpty() }
                }
            }

            val watchObj = json.optJSONObject("watchHistory")
            val parsedWatch = buildMap {
                if (watchObj != null) {
                    val keys = watchObj.keys()
                    while (keys.hasNext()) {
                        val mapKey = keys.next()
                        val item = watchObj.optJSONObject(mapKey) ?: continue
                        val entryKey = item.optString("key")
                            .ifBlank { item.optString("entryKey") }
                            .ifBlank { mapKey }
                        if (entryKey.isBlank()) continue
                        val id = item.optString("id").ifBlank { entryKey }
                        put(
                            entryKey,
                            WatchProgress(
                                entryKey = entryKey,
                                id = id,
                                positionMs = item.optLong("positionMs", 0L).coerceAtLeast(0L),
                                durationMs = item.optLong("durationMs", 0L).coerceAtLeast(0L),
                                updatedAt = item.optLong("updatedAt", 0L).coerceAtLeast(0L),
                            ),
                        )
                    }
                }
            }

            val creatorsArr = json.optJSONArray("discoverCreators")
            val parsedCreators = if (creatorsArr == null) {
                emptyList()
            } else {
                (0 until creatorsArr.length()).mapNotNull { idx ->
                    val obj = creatorsArr.optJSONObject(idx) ?: return@mapNotNull null
                    val base = DiscoverCreator.from(obj)
                    if (base.id.isBlank() && base.url.isBlank()) return@mapNotNull null
                    val addedAt = obj.optLong("addedAt", 0L).coerceAtLeast(0L)
                    if (base.followedAt == 0L && addedAt > 0L) {
                        base.copy(followedAt = addedAt, followed = true)
                    } else {
                        base.copy(followed = true)
                    }
                }
            }

            val accessObj = json.optJSONObject("accessKeys")
            val parsedAccess = buildMap {
                if (accessObj != null) {
                    val keys = accessObj.keys()
                    while (keys.hasNext()) {
                        val mapKey = keys.next()
                        val ak = AccountAccessKey.from(accessObj.optJSONObject(mapKey)) ?: continue
                        put(mapKey, ak)
                    }
                }
            }

            val shelvesArr = json.optJSONArray("visitedShelves")
            val parsedShelves = if (shelvesArr == null) {
                emptyList()
            } else {
                (0 until shelvesArr.length()).mapNotNull { idx ->
                    shelvesArr.optJSONObject(idx)?.let(VisitedShelf::from)?.takeIf { it.peer.isNotBlank() }
                }
            }

            val albumArtObj = json.optJSONObject("albumArt")
            val parsedAlbumArt = buildMap<String, JSONObject> {
                if (albumArtObj != null) {
                    val keys = albumArtObj.keys()
                    while (keys.hasNext()) {
                        val mapKey = keys.next()
                        val item = albumArtObj.optJSONObject(mapKey) ?: continue
                        put(mapKey, item)
                    }
                }
            }

            return AccountState(
                sources = parsedSources,
                metaSources = parsedMetaSources,
                watchHistory = parsedWatch,
                musicState = AccountMusicState.from(json.optJSONObject("musicState")),
                discoverCreators = parsedCreators,
                accessKeys = parsedAccess,
                soulseek = AccountSoulseekConfig.from(json.optJSONObject("soulseek")),
                visitedShelves = parsedShelves,
                networkPrefs = AccountNetworkPrefs.from(json.optJSONObject("networkPrefs")),
                albumArt = parsedAlbumArt,
            )
        }
    }
}

data class AccountSourceAliasUpdate(
    val key: String,
    val alias: String,
) {
    companion object {
        fun from(json: JSONObject?): AccountSourceAliasUpdate? {
            if (json == null) return null
            val key = json.optString("key").trim().lowercase(Locale.ROOT)
            if (key.isEmpty()) return null
            return AccountSourceAliasUpdate(key = key, alias = json.optString("alias"))
        }
    }
}

data class AccountSourcesMergePlan(
    val add: List<SourceSpec> = emptyList(),
    val updateAlias: List<AccountSourceAliasUpdate> = emptyList(),
    val remove: List<String> = emptyList(),
) {
    companion object {
        fun from(json: JSONObject?): AccountSourcesMergePlan {
            if (json == null) return AccountSourcesMergePlan()
            val addArr = json.optJSONArray("add")
            val add = if (addArr == null) emptyList() else (0 until addArr.length()).mapNotNull {
                addArr.optJSONObject(it)?.let(SourceSpec::from)?.takeIf { s -> s.key.isNotBlank() }
            }
            val updArr = json.optJSONArray("updateAlias")
            val updateAlias = if (updArr == null) emptyList() else (0 until updArr.length()).mapNotNull {
                AccountSourceAliasUpdate.from(updArr.optJSONObject(it))
            }
            val remove = json.optJSONArray("remove").strings()
                .map { it.trim().lowercase(Locale.ROOT) }
                .filter { it.isNotEmpty() }
            return AccountSourcesMergePlan(add = add, updateAlias = updateAlias, remove = remove)
        }
    }
}

data class AccountWatchMergePlan(
    val put: List<WatchProgress> = emptyList(),
    val remove: List<String> = emptyList(),
) {
    companion object {
        fun from(json: JSONObject?): AccountWatchMergePlan {
            if (json == null) return AccountWatchMergePlan()
            val putArr = json.optJSONArray("put")
            val put = if (putArr == null) emptyList() else (0 until putArr.length()).mapNotNull { idx ->
                val item = putArr.optJSONObject(idx) ?: return@mapNotNull null
                val entryKey = item.optString("entryKey").ifBlank { item.optString("key") }.trim()
                if (entryKey.isBlank()) return@mapNotNull null
                val id = item.optString("id").ifBlank { entryKey }
                WatchProgress(
                    entryKey = entryKey,
                    id = id,
                    positionMs = item.optLong("positionMs", 0L).coerceAtLeast(0L),
                    durationMs = item.optLong("durationMs", 0L).coerceAtLeast(0L),
                    updatedAt = item.optLong("updatedAt", 0L).coerceAtLeast(0L),
                )
            }
            val remove = json.optJSONArray("remove").strings().map { it.trim() }.filter { it.isNotEmpty() }
            return AccountWatchMergePlan(put = put, remove = remove)
        }
    }
}

data class AccountMusicMergePlan(
    val apply: AccountMusicState? = null,
    val deferred: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject?): AccountMusicMergePlan {
            if (json == null) return AccountMusicMergePlan()
            return AccountMusicMergePlan(
                apply = AccountMusicState.from(json.optJSONObject("apply")),
                deferred = json.optBoolean("deferred", false),
            )
        }
    }
}

data class AccountDiscoverRemoval(
    val key: String = "",
    val source: String = "",
    val id: String = "",
    val url: String = "",
) {
    companion object {
        fun from(json: JSONObject?): AccountDiscoverRemoval? {
            if (json == null) return null
            val key = json.optString("key").trim()
            val source = json.optString("source").trim().lowercase(Locale.ROOT)
            val id = json.optString("id").trim()
            val url = json.optString("url").trim()
            if (key.isEmpty() && id.isEmpty() && url.isEmpty()) return null
            return AccountDiscoverRemoval(key = key, source = source, id = id, url = url)
        }
    }
}

data class AccountDiscoverMergePlan(
    val follow: List<DiscoverCreator> = emptyList(),
    val remove: List<AccountDiscoverRemoval> = emptyList(),
) {
    companion object {
        fun from(json: JSONObject?): AccountDiscoverMergePlan {
            if (json == null) return AccountDiscoverMergePlan()
            val followArr = json.optJSONArray("follow")
            val follow = if (followArr == null) emptyList() else (0 until followArr.length()).mapNotNull { idx ->
                val obj = followArr.optJSONObject(idx) ?: return@mapNotNull null
                val base = DiscoverCreator.from(obj)
                if (base.id.isBlank() && base.url.isBlank()) return@mapNotNull null
                val addedAt = obj.optLong("addedAt", 0L).coerceAtLeast(0L)
                if (base.followedAt == 0L && addedAt > 0L) {
                    base.copy(followedAt = addedAt, followed = true)
                } else {
                    base.copy(followed = true)
                }
            }
            val remArr = json.optJSONArray("remove")
            val remove = if (remArr == null) emptyList() else (0 until remArr.length()).mapNotNull {
                AccountDiscoverRemoval.from(remArr.optJSONObject(it))
            }
            return AccountDiscoverMergePlan(follow = follow, remove = remove)
        }
    }
}

data class AccountAccessKeyPlanItem(
    val id: String,
    val channel: String,
    val epoch: Long,
    val key: String,
    val passUri: String,
    val updatedAt: Long = 0L,
) {
    companion object {
        fun from(json: JSONObject?): AccountAccessKeyPlanItem? {
            if (json == null) return null
            val channel = json.optString("channel").trim().lowercase(Locale.ROOT)
            val epoch = json.optLong("epoch", 0L)
            val key = json.optString("key").trim().lowercase(Locale.ROOT)
            if (channel.isEmpty() || key.isEmpty() || epoch < 1L) return null
            val id = json.optString("id").trim().lowercase(Locale.ROOT).ifBlank { "$channel:$epoch" }
            val passUri = json.optString("passUri").trim().ifBlank { "peartube://access/$channel:$epoch:$key" }
            return AccountAccessKeyPlanItem(
                id = id,
                channel = channel,
                epoch = epoch,
                key = key,
                passUri = passUri,
                updatedAt = json.optLong("updatedAt", 0L).coerceAtLeast(0L),
            )
        }
    }
}

data class AccountAccessKeysMergePlan(
    val add: List<AccountAccessKeyPlanItem> = emptyList(),
    val remove: List<String> = emptyList(),
) {
    companion object {
        fun from(json: JSONObject?): AccountAccessKeysMergePlan {
            if (json == null) return AccountAccessKeysMergePlan()
            val addArr = json.optJSONArray("add")
            val add = if (addArr == null) emptyList() else (0 until addArr.length()).mapNotNull {
                AccountAccessKeyPlanItem.from(addArr.optJSONObject(it))
            }
            val remove = json.optJSONArray("remove").strings()
                .map { it.trim().lowercase(Locale.ROOT) }
                .filter { it.isNotEmpty() }
            return AccountAccessKeysMergePlan(add = add, remove = remove)
        }
    }
}

data class AccountSoulseekMergePlan(
    val apply: AccountSoulseekConfig? = null,
) {
    companion object {
        fun from(json: JSONObject?): AccountSoulseekMergePlan {
            if (json == null) return AccountSoulseekMergePlan()
            return AccountSoulseekMergePlan(
                apply = AccountSoulseekConfig.from(json.optJSONObject("apply")),
            )
        }
    }
}

data class AccountVisitedShelvesMergePlan(
    val list: List<VisitedShelf> = emptyList(),
    val changed: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject?): AccountVisitedShelvesMergePlan {
            if (json == null) return AccountVisitedShelvesMergePlan()
            val arr = json.optJSONArray("list")
            val list = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull {
                arr.optJSONObject(it)?.let(VisitedShelf::from)?.takeIf { s -> s.peer.isNotBlank() }
            }
            return AccountVisitedShelvesMergePlan(
                list = list,
                changed = json.optBoolean("changed", false),
            )
        }
    }
}

data class AccountNetworkPrefsMergePlan(
    val apply: AccountNetworkPrefs? = null,
    val restartNeeded: Boolean = false,
) {
    companion object {
        fun from(json: JSONObject?): AccountNetworkPrefsMergePlan {
            if (json == null) return AccountNetworkPrefsMergePlan()
            return AccountNetworkPrefsMergePlan(
                apply = AccountNetworkPrefs.from(json.optJSONObject("apply")),
                restartNeeded = json.optBoolean("restartNeeded", false),
            )
        }
    }
}

data class AccountMergePlan(
    val sources: AccountSourcesMergePlan = AccountSourcesMergePlan(),
    val watchHistory: AccountWatchMergePlan = AccountWatchMergePlan(),
    val musicState: AccountMusicMergePlan = AccountMusicMergePlan(),
    val discoverCreators: AccountDiscoverMergePlan = AccountDiscoverMergePlan(),
    val accessKeys: AccountAccessKeysMergePlan = AccountAccessKeysMergePlan(),
    val soulseek: AccountSoulseekMergePlan = AccountSoulseekMergePlan(),
    val visitedShelves: AccountVisitedShelvesMergePlan = AccountVisitedShelvesMergePlan(),
    val networkPrefs: AccountNetworkPrefsMergePlan = AccountNetworkPrefsMergePlan(),
    val albumArt: Map<String, JSONObject> = emptyMap(),
) {
    companion object {
        fun from(json: JSONObject?): AccountMergePlan {
            if (json == null) return AccountMergePlan()
            val artObj = json.optJSONObject("albumArt")
            val parsedAlbumArt = buildMap {
                if (artObj != null) {
                    val keys = artObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        artObj.optJSONObject(k)?.let { put(k, it) }
                    }
                }
            }
            return AccountMergePlan(
                sources = AccountSourcesMergePlan.from(json.optJSONObject("sources")),
                watchHistory = AccountWatchMergePlan.from(json.optJSONObject("watchHistory")),
                musicState = AccountMusicMergePlan.from(json.optJSONObject("musicState")),
                discoverCreators = AccountDiscoverMergePlan.from(json.optJSONObject("discoverCreators")),
                accessKeys = AccountAccessKeysMergePlan.from(json.optJSONObject("accessKeys")),
                soulseek = AccountSoulseekMergePlan.from(json.optJSONObject("soulseek")),
                visitedShelves = AccountVisitedShelvesMergePlan.from(json.optJSONObject("visitedShelves")),
                networkPrefs = AccountNetworkPrefsMergePlan.from(json.optJSONObject("networkPrefs")),
                albumArt = parsedAlbumArt,
            )
        }
    }
}

data class PairPendingRequest(
    val requestId: String,
    val deviceName: String,
    val sasCode: String,
    val channelWriterKey: String = "",
) {
    companion object {
        fun from(json: JSONObject?): PairPendingRequest? {
            if (json == null) return null
            val requestId = json.optString("requestId")
            val sasCode = json.optString("sasCode")
            if (requestId.isBlank() && sasCode.isBlank()) return null
            val writerKey = json.optString("channelWriterKey").ifBlank { json.optString("writerKey") }
            return PairPendingRequest(
                requestId = requestId,
                deviceName = json.optString("deviceName").ifBlank { "New Device" },
                sasCode = sasCode,
                channelWriterKey = writerKey,
            )
        }
    }
}

data class PairJoining(
    val sasCode: String,
    val deviceName: String = "",
    val startedAt: Long = 0L,
) {
    companion object {
        fun from(json: JSONObject?): PairJoining? {
            if (json == null) return null
            val sasCode = json.optString("sasCode")
            if (sasCode.isBlank()) return null
            return PairJoining(
                sasCode = sasCode,
                deviceName = json.optString("deviceName"),
                startedAt = json.optLong("startedAt", 0L).coerceAtLeast(0L),
            )
        }
    }
}

data class PairPhoneConnected(
    val phoneName: String = "",
    val ownerPub: String = "",
) {
    companion object {
        fun from(json: JSONObject?): PairPhoneConnected? {
            if (json == null) return null
            val phoneName = json.optString("phoneName")
            val ownerPub = json.optString("ownerPub")
            if (phoneName.isBlank() && ownerPub.isBlank()) return null
            return PairPhoneConnected(
                phoneName = phoneName.ifBlank { "PearTube Phone" },
                ownerPub = ownerPub,
            )
        }
    }
}

data class PairAccepting(
    val requestId: String = "",
    val sessionId: String = "",
    val sasCode: String = "",
    val deviceName: String = "",
    val peerKey: String = "",
    val state: String = "",
) {
    companion object {
        fun from(json: JSONObject?): PairAccepting? {
            if (json == null) return null
            val requestId = json.optString("requestId")
            val sessionId = json.optString("sessionId")
            val sasCode = json.optString("sasCode")
            if (requestId.isBlank() && sessionId.isBlank() && sasCode.isBlank()) return null
            return PairAccepting(
                requestId = requestId,
                sessionId = sessionId,
                sasCode = sasCode,
                deviceName = json.optString("deviceName").ifBlank { "PearTube TV" },
                peerKey = json.optString("peerKey"),
                state = json.optString("state"),
            )
        }
    }
}

data class PairEvent(
    val type: String = "",
    val role: String = "",
    val sessionId: String = "",
    val requestId: String = "",
    val code: String = "",
    val phoneName: String = "",
    val deviceName: String = "",
    val ownerPub: String = "",
    val peerKey: String = "",
    val channelKey: String = "",
    val accountKey: String = "",
    val inviterName: String = "",
    val reopenNeeded: Boolean = false,
    val step: String = "",
    val reason: String = "",
    val rolledBack: Boolean = false,
    val at: Long = 0L,
) {
    companion object {
        fun from(json: JSONObject?): PairEvent? {
            if (json == null) return null
            val type = json.optString("type").trim()
            if (type.isEmpty()) return null
            return PairEvent(
                type = type,
                role = json.optString("role"),
                sessionId = json.optString("sessionId"),
                requestId = json.optString("requestId"),
                code = json.optString("code").ifBlank { json.optString("sasCode") },
                phoneName = json.optString("phoneName"),
                deviceName = json.optString("deviceName"),
                ownerPub = json.optString("ownerPub"),
                peerKey = json.optString("peerKey"),
                channelKey = json.optString("channelKey"),
                accountKey = json.optString("accountKey"),
                inviterName = json.optString("inviterName"),
                reopenNeeded = json.optBoolean("reopenNeeded", false),
                step = json.optString("step"),
                reason = json.optString("reason"),
                rolledBack = json.optBoolean("rolledBack", false),
                at = json.optLong("at", 0L).coerceAtLeast(0L),
            )
        }
    }
}

data class PairStatus(
    val active: Boolean = false,
    val mode: String = "",
    val sessionId: String = "",
    val uri: String = "",
    val qrPayload: String = "",
    val code: String = "",
    val expiresAt: Long = 0L,
    val state: String = "",
    val sasCode: String = "",
    val phoneConnected: PairPhoneConnected? = null,
    val pendingRequest: PairPendingRequest? = null,
    val joining: PairJoining? = null,
    val accepting: PairAccepting? = null,
    val lastEvent: PairEvent? = null,
) {
    val effectiveQrPayload: String get() = qrPayload.ifBlank { uri }

    companion object {
        fun from(json: JSONObject?): PairStatus {
            if (json == null) return PairStatus()
            return PairStatus(
                active = json.optBoolean("active", false),
                mode = json.optString("mode"),
                sessionId = json.optString("sessionId"),
                uri = json.optString("uri"),
                qrPayload = json.optString("qrPayload"),
                code = json.optString("code"),
                expiresAt = json.optLong("expiresAt", 0L).coerceAtLeast(0L),
                state = json.optString("state"),
                sasCode = json.optString("sasCode"),
                phoneConnected = PairPhoneConnected.from(json.optJSONObject("phoneConnected")),
                pendingRequest = PairPendingRequest.from(json.optJSONObject("pendingRequest")),
                joining = PairJoining.from(json.optJSONObject("joining")),
                accepting = PairAccepting.from(json.optJSONObject("accepting")),
                lastEvent = PairEvent.from(json.optJSONObject("lastEvent")),
            )
        }
    }
}

data class PairAcceptResult(
    val mode: String = "candidate",
    val requestId: String = "",
    val sessionId: String = "",
    val sasCode: String = "",
    val deviceName: String = "PearTube TV",
    val peerKey: String = "",
    val state: String = "",
) {
    companion object {
        fun from(json: JSONObject?): PairAcceptResult {
            if (json == null) return PairAcceptResult()
            return PairAcceptResult(
                mode = json.optString("mode", "candidate"),
                requestId = json.optString("requestId"),
                sessionId = json.optString("sessionId"),
                sasCode = json.optString("sasCode"),
                deviceName = json.optString("deviceName").ifBlank { "PearTube TV" },
                peerKey = json.optString("peerKey"),
                state = json.optString("state"),
            )
        }
    }
}

data class PairCandidateApproveResult(
    val approved: Boolean = false,
    val linked: Boolean = false,
    val reason: String = "",
    val rolledBack: Boolean = false,
    val sasCode: String = "",
    val deviceName: String = "",
    val channelKey: String = "",
) {
    companion object {
        fun from(json: JSONObject?): PairCandidateApproveResult {
            if (json == null) return PairCandidateApproveResult()
            val linked = json.optBoolean("linked", false)
            return PairCandidateApproveResult(
                approved = json.optBoolean("approved", linked),
                linked = linked,
                reason = json.optString("reason"),
                rolledBack = json.optBoolean("rolledBack", false),
                sasCode = json.optString("sasCode"),
                deviceName = json.optString("deviceName"),
                channelKey = json.optString("channelKey"),
            )
        }
    }
}

data class CandidatePairUri(
    val uri: String,
    val token: String,
    val peerKey: String,
    val lanHost: String = "",
    val lanPort: Int = 0,
)

private val PAIR_CANDIDATE_URI_RE = Regex("^peartube:(?://)?pair/([^?#]+)(?:\\?([^#]*))?$", RegexOption.IGNORE_CASE)
private val HEX64_LOWER_RE = Regex("^[0-9a-f]{64}$")
private val BASE64URL_RE = Regex("^[A-Za-z0-9_-]+$")

private fun base64UrlDecodedByteLength(token: String): Int? {
    if (token.isEmpty() || !BASE64URL_RE.matches(token)) return null
    val mod = token.length % 4
    if (mod == 1) return null
    return (token.length / 4) * 3 + when (mod) {
        2 -> 1
        3 -> 2
        else -> 0
    }
}

/**
 * Strictly validates a QR-only candidate pairing URI (`peartube://pair/<token>?m=c&pk=<64-hex>`).
 * Rejects short codes (`PT-…`, 8-char codes), inviter-mode URIs without `m=c`, missing/invalid `pk`,
 * or tokens that do not decode to the 48-byte `(sessionId[16] || candidateSecret[32])` payload.
 */
fun parseCandidatePairUri(raw: String): Result<CandidatePairUri> {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) {
        return Result.failure(IllegalArgumentException("Scan the QR code shown on your TV."))
    }
    val match = PAIR_CANDIDATE_URI_RE.matchEntire(trimmed)
        ?: return Result.failure(IllegalArgumentException("Candidate pairing requires a QR code from your TV."))
    val token = match.groupValues[1].trim()
    val queryRaw = match.groupValues[2]
    val decodedLen = base64UrlDecodedByteLength(token)
    if (decodedLen != 48) {
        return Result.failure(IllegalArgumentException("Malformed TV pairing QR payload."))
    }
    val query = LinkedHashMap<String, String>()
    if (queryRaw.isNotBlank()) {
        for (part in queryRaw.split('&')) {
            if (part.isEmpty()) continue
            val eq = part.indexOf('=')
            val k = (if (eq >= 0) part.substring(0, eq) else part).trim()
            val v = if (eq >= 0) part.substring(eq + 1).trim() else ""
            if (k.isNotEmpty()) query[k] = v
        }
    }
    val mode = query["m"] ?: query["mode"] ?: ""
    val isCandidate = mode.equals("c", ignoreCase = true) || mode.equals("candidate", ignoreCase = true)
    if (!isCandidate) {
        return Result.failure(IllegalArgumentException("This QR code is not a TV candidate link code."))
    }
    val pk = (query["pk"] ?: "").trim().lowercase(Locale.ROOT)
    if (!HEX64_LOWER_RE.matches(pk)) {
        return Result.failure(IllegalArgumentException("TV pairing QR code is missing a valid 64-hex peer key."))
    }
    var lanHost = ""
    var lanPort = 0
    val rawLan = query["lan"].orEmpty()
    if (rawLan.isNotBlank()) {
        val decodedLan = runCatching { java.net.URLDecoder.decode(rawLan, "UTF-8") }.getOrDefault(rawLan)
        val colon = decodedLan.lastIndexOf(':')
        if (colon > 0) {
            lanHost = decodedLan.substring(0, colon).trim()
            lanPort = decodedLan.substring(colon + 1).trim().toIntOrNull() ?: 0
        }
    }
    return Result.success(
        CandidatePairUri(
            uri = trimmed,
            token = token,
            peerKey = pk,
            lanHost = lanHost,
            lanPort = lanPort,
        ),
    )
}

fun formatSasSpaced(code: String): String =
    code.filter { it.isDigit() }.toCharArray().joinToString(" ")

fun formatSasAccessible(code: String): String =
    code.filter { it.isDigit() }.toCharArray().joinToString(", ")

data class RecoveryPhraseDraft(
    val mnemonic: String,
    val channelKey: String,
    val accountKey: String,
) {
    val words: List<String>
        get() = mnemonic.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }

    companion object {
        fun from(json: JSONObject?): RecoveryPhraseDraft {
            if (json == null) return RecoveryPhraseDraft("", "", "")
            return RecoveryPhraseDraft(
                mnemonic = json.optString("mnemonic"),
                channelKey = json.optString("channelKey"),
                accountKey = json.optString("accountKey"),
            )
        }
    }
}

data class PairJoinResult(
    val paired: Boolean = false,
    val sasCode: String = "",
    val masterSeed: String = "",
    val mnemonic: String = "",
    val channelKey: String = "",
    val accountKey: String = "",
    val inviterName: String = "",
    val reopenNeeded: Boolean = false,
) {
    val hasSecret: Boolean get() = masterSeed.isNotBlank() || mnemonic.isNotBlank()

    companion object {
        fun from(json: JSONObject?): PairJoinResult {
            if (json == null) return PairJoinResult()
            val seed = json.optString("masterSeed").trim()
            val legacyMnemonic = if (seed.isEmpty()) json.optString("mnemonic").trim() else ""
            return PairJoinResult(
                paired = json.optBoolean("paired", false),
                sasCode = json.optString("sasCode"),
                masterSeed = seed,
                mnemonic = legacyMnemonic,
                channelKey = json.optString("channelKey"),
                accountKey = json.optString("accountKey"),
                inviterName = json.optString("inviterName"),
                reopenNeeded = json.optBoolean("reopenNeeded", false),
            )
        }
    }
}

data class ClaimDeviceResult(
    val claimed: Boolean = false,
    val reopenNeeded: Boolean = false,
    val channel: String = "",
    val writer: String = "",
) {
    companion object {
        fun from(json: JSONObject?): ClaimDeviceResult {
            if (json == null) return ClaimDeviceResult()
            return ClaimDeviceResult(
                claimed = json.optBoolean("claimed", false),
                reopenNeeded = json.optBoolean("reopenNeeded", false),
                channel = json.optString("channel"),
                writer = json.optString("writer"),
            )
        }
    }
}

data class PendingLocalMigration(
    val masterSeed: String = "",
    val mnemonic: String = "",
    val channelKey: String = "",
    val accountKey: String = "",
    val inviterName: String = "",
    val deviceName: String = "",
    val localChannelKey: String = "",
    val localEntryCount: Int = 0,
)

private val SHORT_PAIR_CODE_RE = Regex("^PT-[0-9A-Za-z-]+$", RegexOption.IGNORE_CASE)

fun isPairInviteInput(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return false
    if (trimmed.startsWith("peartube://pair/", ignoreCase = true)) return true
    return trimmed.length >= 20 && SHORT_PAIR_CODE_RE.matches(trimmed)
}

data class OpenUriResult(
    val action: String,
    val source: SourceInfo?,
    val entry: Entry?,
    val receiver: CastReceiver? = null,
    val channel: String = "",
    val epoch: Long = 0L,
    val key: String = "",
) {
    companion object {
        fun from(json: JSONObject) = OpenUriResult(
            action = json.optString("action"),
            source = json.optJSONObject("source")?.let(SourceInfo::from),
            entry = json.optJSONObject("entry")?.let(Entry::from),
            receiver = json.optJSONObject("receiver")?.let(CastReceiver::from),
            channel = json.optString("channel").trim().lowercase(Locale.ROOT),
            epoch = json.optLong("epoch", 0L).coerceAtLeast(0L),
            key = json.optString("key").trim().lowercase(Locale.ROOT),
        )
    }
}

/** One global search row (src/search.js): a file a relay this app does not follow holds whole. Play it with openUri. */
data class GlobalHit(
    val key: String,
    val id: String,
    val title: String,
    val size: Long,
    val relays: Int,
    val magnetUrl: String,
) {
    companion object {
        fun from(json: JSONObject) = GlobalHit(
            key = json.optString("key"),
            id = json.optString("id"),
            title = json.optString("title", json.optString("id")),
            size = json.optLong("size"),
            relays = json.optInt("relays", 1),
            magnetUrl = json.optString("magnetUrl"),
        )
    }
}

/** A search across relays the app does not follow: its query, rows, and when it was last asked. */
data class GlobalSearch(
    val query: String = "",
    val rows: List<GlobalHit> = emptyList(),
    val busy: Boolean = false,
    val error: String? = null,
    val askedAt: Long = 0L,
)

data class ExternalCastTarget(
    val id: String = "",
    val imdbId: String = "",
    val type: String = "movie",
    val title: String = "",
    val year: Int? = null,
    val season: Int? = null,
    val episode: Int? = null,
)

data class PendingCast(
    val entryKey: String,
    val title: String,
    val startPositionMs: Long,
    val streamUrl: String = "",
    val id: String = "",
    val size: Long = 0L,
    val entry: Entry? = null,
    val externalTarget: ExternalCastTarget? = null,
    val externalCandidate: ExternalCandidate? = null,
    val watchQualities: List<VideoQualityOption> = emptyList(),
    val isAudio: Boolean = false,
    val artist: String = "",
    val album: String = "",
    val artUrl: String = "",
    val streamUserAgent: String = "",
    val externalVideoId: String = "",
    val musicTrack: TrackItem? = null,
)

data class WatchProgress(
    val entryKey: String,
    val id: String,
    val positionMs: Long,
    val durationMs: Long,
    val updatedAt: Long,
    /** The furthest position ever reached. Chapter watched marks read it; resume never does. */
    val furthestMs: Long = positionMs,
) {
    val partial: Boolean get() = positionMs > 0 && (durationMs <= 0 || positionMs < durationMs - 10_000)
    /** The local record. [furthestMs] stays on the device: account payloads use [accountJson]. */
    fun json(): JSONObject = accountJson().put("furthestMs", furthestMs)
    /** The account sync payload: the resume point only, never the furthest position. */
    fun accountJson(): JSONObject = JSONObject().put("entryKey", entryKey).put("id", id)
        .put("positionMs", positionMs).put("durationMs", durationMs).put("updatedAt", updatedAt)
    companion object {
        fun from(json: JSONObject): WatchProgress {
            val positionMs = json.optLong("positionMs")
            return WatchProgress(json.getString("entryKey"), json.getString("id"),
                positionMs, json.optLong("durationMs"), json.optLong("updatedAt"),
                maxOf(positionMs, json.optLong("furthestMs")))
        }

        /** The next record for [entryKey]: the resume point moves freely, the furthest position only rises. */
        fun next(prev: WatchProgress?, entryKey: String, id: String, positionMs: Long, durationMs: Long, now: Long) =
            WatchProgress(entryKey, id, positionMs, durationMs, now, maxOf(prev?.furthestMs ?: 0L, positionMs))

        /** Raises each record's furthest position from [furthest] (the sealed device-local copy); resume points stay. */
        fun withFurthest(history: Map<String, WatchProgress>, furthest: Map<String, Long>): Map<String, WatchProgress> =
            history.mapValues { (k, p) ->
                val f = furthest[k] ?: 0L
                if (f > p.furthestMs) p.copy(furthestMs = f) else p
            }
    }
}

data class CastReceiver(
    val id: String,
    val name: String,
    val host: String? = null,
    val port: Int = 0,
    val publicKey: String = "",
    val online: Boolean = false,
    val paired: Boolean = false,
    val p2p: Boolean = false,
    val transport: String = "",
    val auth: String = "code",
    val current: Boolean = true,
) {
    companion object {
        fun from(json: JSONObject) = CastReceiver(
            id = json.optString("id"),
            name = json.optString("name", "PearTube TV"),
            host = json.optString("host").takeUnless { json.isNull("host") || it.isEmpty() },
            port = json.optInt("port"),
            publicKey = json.optString("publicKey"),
            online = json.optBoolean("online"),
            paired = json.optBoolean("paired"),
            p2p = json.optBoolean("p2p"),
            transport = json.optString("transport"),
            auth = json.optString("auth", "code"),
            current = json.optBoolean("current", true),
        )
    }
}

data class CastEntryMeta(
    val key: String = "",
    val id: String = "",
    val title: String = "",
    val size: Long = 0L,
    val sha256: String = "",
) {
    companion object {
        fun from(json: JSONObject) = CastEntryMeta(
            key = json.optString("key"),
            id = json.optString("id"),
            title = json.optString("title"),
            size = json.optLong("size"),
            sha256 = json.optString("sha256"),
        )
    }
}

data class CastPlaybackState(
    val status: String = "idle",
    val mode: String? = null,
    val entry: CastEntryMeta? = null,
    val positionMs: Long = 0L,
    val durationMs: Long? = null,
    val playing: Boolean = false,
    val buffering: Boolean = false,
    val ended: Boolean = false,
    val p2pPeers: Long = 0L,
    val cachedBytes: Long = 0L,
    val seeding: Boolean = false,
    val error: String? = null,
) {
    companion object {
        fun from(json: JSONObject?) = if (json == null) CastPlaybackState() else CastPlaybackState(
            status = json.optString("status", "idle"),
            mode = json.optString("mode").takeUnless { json.isNull("mode") || it.isEmpty() },
            entry = json.optJSONObject("entry")?.let(CastEntryMeta::from),
            positionMs = json.optLong("positionMs"),
            durationMs = if (json.isNull("durationMs")) null else json.optLong("durationMs"),
            playing = json.optBoolean("playing"),
            buffering = json.optBoolean("buffering"),
            ended = json.optBoolean("ended"),
            p2pPeers = json.optLong("p2pPeers"),
            cachedBytes = json.optLong("cachedBytes"),
            seeding = json.optBoolean("seeding"),
            error = json.optString("error").takeUnless { json.isNull("error") || it.isEmpty() },
        )
    }
}

data class CastSession(
    val receiverId: String,
    val receiverName: String,
    val transport: String = "",
    val state: CastPlaybackState = CastPlaybackState(),
) {
    companion object {
        fun from(json: JSONObject) = CastSession(
            receiverId = json.optString("receiverId"),
            receiverName = json.optString("receiverName", "PearTube TV"),
            transport = json.optString("transport"),
            state = CastPlaybackState.from(json.optJSONObject("state")),
        )
    }
}

data class CastStatus(
    val receivers: List<CastReceiver> = emptyList(),
    val session: CastSession? = null,
) {
    companion object {
        fun from(json: JSONObject?): CastStatus {
            if (json == null) return CastStatus()
            val arr = json.optJSONArray("receivers")
            return CastStatus(
                receivers = if (arr == null) emptyList() else List(arr.length()) { CastReceiver.from(arr.getJSONObject(it)) },
                session = json.optJSONObject("session")?.let(CastSession::from),
            )
        }
    }
}

data class VideoQualityOption(
    val id: String,
    val label: String = "",
    val height: Int = 0,
    val codec: String = "",
    val streamUrl: String = "",
    val directUrl: String = "",
) {
    val displayLabel: String get() = label.ifBlank { id.ifBlank { if (height > 0) "${height}p" else "Audio" } }

    companion object {
        fun from(json: JSONObject): VideoQualityOption {
            val id = json.cleanString("id")
            val height = json.optNonNegativeLong("height")?.toInt() ?: 0
            val label = json.cleanString("label").ifBlank {
                if (height > 0) "${height}p" else id.ifBlank { "Audio only" }
            }
            return VideoQualityOption(
                id = id.ifBlank { if (height > 0) "${height}p" else "audio" },
                label = label,
                height = height,
                codec = json.cleanString("codec"),
                streamUrl = json.cleanString("streamUrl"),
                directUrl = json.cleanString("directUrl"),
            )
        }
    }
}

data class VideoChapter(
    val title: String,
    val startSec: Long,
    val endSec: Long? = null,
) {
    companion object {
        fun from(json: JSONObject): VideoChapter = VideoChapter(
            title = json.cleanString("title"),
            startSec = json.optNonNegativeLong("startSec") ?: 0L,
            endSec = json.optPositiveLong("endSec"),
        )
    }
}

/**
 * Sprite sheets of small frames at a fixed interval (YouTube storyboards). [sheets] are loopback
 * `/v1/discover/thumb/:token` paths, so the frames take the same private route as Discover thumbnails.
 */
data class VideoStoryboard(
    val width: Int,
    val height: Int,
    val cols: Int,
    val rows: Int,
    val count: Int,
    val intervalMs: Long,
    val sheets: List<String>,
) {
    companion object {
        fun from(json: JSONObject?): VideoStoryboard? {
            if (json == null) return null
            val sheetsArr = json.optJSONArray("sheets") ?: return null
            val sheets = (0 until sheetsArr.length()).map { sheetsArr.optString(it).trim() }
            val sb = VideoStoryboard(
                width = json.optInt("width"),
                height = json.optInt("height"),
                cols = json.optInt("cols"),
                rows = json.optInt("rows"),
                count = json.optInt("count"),
                intervalMs = json.optLong("intervalMs"),
                sheets = sheets,
            )
            val valid = sb.width > 0 && sb.height > 0 && sb.cols > 0 && sb.rows > 0 && sb.count > 0 &&
                sb.intervalMs > 0 && sheets.isNotEmpty() && sheets.none { it.isEmpty() }
            return sb.takeIf { valid }
        }
    }
}

data class VideoSubtitleTrack(
    val lang: String,
    val name: String = "",
    val auto: Boolean = false,
    val url: String = "",
) {
    val displayName: String get() = name.ifBlank { lang.ifBlank { "Captions" } }

    companion object {
        fun from(json: JSONObject): VideoSubtitleTrack {
            val lang = json.cleanString("lang").ifBlank { "und" }
            return VideoSubtitleTrack(
                lang = lang,
                name = json.cleanString("name").ifBlank { lang },
                auto = json.optBoolean("auto", false),
                url = json.cleanString("url"),
            )
        }
    }
}

data class DiscoverWatchCreator(
    val id: String = "",
    val source: String = "",
    val name: String = "",
    val handle: String = "",
    val url: String = "",
    val channelId: String = "",
    val avatar: String = "",
    val subscriberText: String = "",
    val followed: Boolean = false,
) {
    val displayName: String get() = name.ifBlank { handle }.ifBlank { id }

    companion object {
        fun from(json: JSONObject?): DiscoverWatchCreator {
            if (json == null) return DiscoverWatchCreator()
            val id = json.cleanString("id")
            val handle = json.cleanString("handle")
            val name = json.cleanString("name").ifBlank { handle }.ifBlank { id }
            return DiscoverWatchCreator(
                id = id,
                source = json.cleanString("source").lowercase(Locale.ROOT),
                name = name,
                handle = handle,
                url = json.cleanString("url"),
                channelId = json.cleanString("channelId"),
                avatar = json.cleanString("avatar").ifBlank { json.cleanString("avatarUrl") },
                subscriberText = json.cleanString("subscriberText"),
                followed = json.optBoolean("followed", false),
            )
        }
    }
}

data class DiscoverWatchResult(
    val id: String,
    val source: String = "",
    val title: String = "",
    val description: String = "",
    val duration: Long? = null,
    val uploadDate: String = "",
    val viewCount: Long? = null,
    val isLive: Boolean = false,
    val thumbnail: String = "",
    val webpageUrl: String = "",
    val acquireId: String = "",
    val inLibrary: Boolean = false,
    val creator: DiscoverWatchCreator = DiscoverWatchCreator(),
    val selectedQuality: String = "",
    val streamUrl: String = "",
    val qualities: List<VideoQualityOption> = emptyList(),
    val chapters: List<VideoChapter> = emptyList(),
    val subtitles: List<VideoSubtitleTrack> = emptyList(),
    val related: List<DiscoverItem> = emptyList(),
    val storyboard: VideoStoryboard? = null,
) {
    /** A YouTube reply without frames: the player asks for them in the background after playback starts. */
    val wantsStoryboardFollowUp: Boolean
        get() = storyboard == null && webpageUrl.isNotBlank() && source.trim().equals("youtube", ignoreCase = true)

    companion object {
        fun from(json: JSONObject): DiscoverWatchResult {
            val qualitiesArr = json.optJSONArray("qualities")
            val qualities = if (qualitiesArr == null) {
                emptyList()
            } else {
                (0 until qualitiesArr.length()).mapNotNull { idx ->
                    qualitiesArr.optJSONObject(idx)?.let(VideoQualityOption::from)
                }
            }
            val chaptersArr = json.optJSONArray("chapters")
            val chapters = if (chaptersArr == null) {
                emptyList()
            } else {
                (0 until chaptersArr.length()).mapNotNull { idx ->
                    chaptersArr.optJSONObject(idx)?.let(VideoChapter::from)
                }
            }
            val subsArr = json.optJSONArray("subtitles")
            val subtitles = if (subsArr == null) {
                emptyList()
            } else {
                (0 until subsArr.length()).mapNotNull { idx ->
                    subsArr.optJSONObject(idx)?.let(VideoSubtitleTrack::from)?.takeIf { it.url.isNotBlank() }
                }
            }
            val relatedArr = json.optJSONArray("related")
            val related = if (relatedArr == null) {
                emptyList()
            } else {
                (0 until relatedArr.length()).mapNotNull { idx ->
                    relatedArr.optJSONObject(idx)?.let(DiscoverItem::from)
                }
            }
            return DiscoverWatchResult(
                id = json.cleanString("id"),
                source = json.cleanString("source").lowercase(Locale.ROOT),
                title = json.cleanString("title"),
                description = json.cleanString("description"),
                duration = json.optPositiveLong("duration"),
                uploadDate = json.cleanString("uploadDate"),
                viewCount = json.optNonNegativeLong("viewCount"),
                isLive = json.optBoolean("isLive", false),
                thumbnail = json.cleanString("thumbnail"),
                webpageUrl = json.cleanString("webpageUrl"),
                acquireId = json.cleanString("acquireId"),
                inLibrary = json.optBoolean("inLibrary", false),
                creator = DiscoverWatchCreator.from(json.optJSONObject("creator")),
                selectedQuality = json.cleanString("selectedQuality"),
                streamUrl = json.cleanString("streamUrl"),
                qualities = qualities,
                chapters = chapters,
                subtitles = subtitles,
                related = related,
                storyboard = VideoStoryboard.from(json.optJSONObject("storyboard")),
            )
        }
    }
}

data class DiscoverChannelProfile(
    val id: String = "",
    val source: String = "",
    val handle: String = "",
    val name: String = "",
    val url: String = "",
    val channelId: String = "",
    val avatar: String = "",
    val banner: String = "",
    val description: String = "",
    val subscriberText: String = "",
    val verified: Boolean = false,
    val followed: Boolean = false,
) {
    val displayName: String get() = name.ifBlank { handle }.ifBlank { id }

    companion object {
        fun from(json: JSONObject?): DiscoverChannelProfile {
            if (json == null) return DiscoverChannelProfile()
            val id = json.cleanString("id")
            val handle = json.cleanString("handle")
            val name = json.cleanString("name").ifBlank { handle }.ifBlank { id }
            return DiscoverChannelProfile(
                id = id,
                source = json.cleanString("source").lowercase(Locale.ROOT),
                handle = handle,
                name = name,
                url = json.cleanString("url"),
                channelId = json.cleanString("channelId"),
                avatar = json.cleanString("avatar").ifBlank { json.cleanString("avatarUrl") },
                banner = json.cleanString("banner").ifBlank { json.cleanString("bannerUrl") },
                description = json.cleanString("description"),
                subscriberText = json.cleanString("subscriberText"),
                verified = json.optBoolean("verified", false),
                followed = json.optBoolean("followed", false),
            )
        }
    }
}

data class DiscoverChannelResult(
    val creator: DiscoverChannelProfile = DiscoverChannelProfile(),
    val items: List<DiscoverItem> = emptyList(),
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
    val totalItems: Long? = null,
    val tabs: List<String> = emptyList(),
    val errors: List<DiscoverFeedError> = emptyList(),
) {
    companion object {
        fun from(json: JSONObject): DiscoverChannelResult {
            val itemsArr = json.optJSONArray("items")
            val items = if (itemsArr == null) {
                emptyList()
            } else {
                (0 until itemsArr.length()).mapNotNull { idx ->
                    itemsArr.optJSONObject(idx)?.let(DiscoverItem::from)
                }
            }
            val tabsArr = json.optJSONArray("tabs")
            val tabs = if (tabsArr == null) {
                emptyList()
            } else {
                (0 until tabsArr.length()).mapNotNull { idx ->
                    tabsArr.optString(idx).trim().takeIf { it.isNotEmpty() }
                }
            }
            val cursor = json.cleanString("nextCursor").takeIf { it.isNotEmpty() }
            return DiscoverChannelResult(
                creator = DiscoverChannelProfile.from(json.optJSONObject("creator")),
                items = items,
                nextCursor = cursor,
                hasMore = json.optBoolean("hasMore", cursor != null) && cursor != null,
                totalItems = json.optNonNegativeLong("totalItems")?.takeIf { it > 0L },
                tabs = tabs,
                errors = DiscoverFeedError.listFrom(json),
            )
        }
    }
}

private fun JSONObject.cleanString(key: String): String =
    if (!has(key) || isNull(key)) "" else optString(key).trim()

private fun JSONObject.optNonNegativeLong(key: String): Long? {
    if (!has(key) || isNull(key)) return null
    val raw = opt(key)
    val value = when (raw) {
        is Number -> raw.toLong()
        is String -> raw.toDoubleOrNull()?.toLong() ?: -1L
        else -> -1L
    }
    return value.takeIf { it >= 0L }
}

private fun JSONObject.optPositiveLong(key: String): Long? =
    optNonNegativeLong(key)?.takeIf { it > 0L }

private fun JSONArray?.strings(): List<String> =
    if (this == null) emptyList() else List(length()) { getString(it) }

fun formatRate(bps: Long): String =
    if (bps <= 0L) "0 B/s" else "${formatBytes(bps)}/s"

fun p2pSummary(status: Status?): String? {
    val st = status ?: return null
    val routes = listOf("Private" to st.routes.privateRoute, "Public DHT" to st.routes.publicRoute, "LAN" to st.routes.lan)
    if (st.downBps <= 0 && st.upBps <= 0 && st.inflightBlocks <= 0 &&
        routes.all { (_, route) -> route.rxBytes == 0L && route.txBytes == 0L }) return null
    val rtt = if (st.rtt > 0) " · ${st.rtt} ms" else ""
    val paths = routes.joinToString(" · ") { (name, route) ->
        "$name ↓ ${formatBytes(route.rxBytes)} ↑ ${formatBytes(route.txBytes)}"
    }
    return "P2P ↓ ${formatBytes(st.downBps)}/s · ↑ ${formatBytes(st.upBps)}/s · ${st.inflightBlocks} blks$rtt\n$paths"
}
