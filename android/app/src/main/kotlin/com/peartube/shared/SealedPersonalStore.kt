package com.peartube.shared

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.peartube.app.WatchProgress
import org.json.JSONObject
import java.net.URI
import java.security.KeyStore
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware-Keystore AES-256-GCM at-rest sealing for device-local watch history and recent watches
 * while a Recovery Vault is configured.
 *
 * Files are written only while the vault is unlocked, loaded into memory after unlock, and cleared
 * from RAM whenever the vault locks — preserving zero plaintext personal files on disk while
 * ensuring watch history and recently watched rows survive app updates, offline periods, and
 * unindexed account writes.
 */
object SealedPersonalBlob {
    const val WATCH_HISTORY_FILE = "watch-history.sealed"
    const val RECENT_WATCHES_FILE = "recent-watches.sealed"
    private const val KEY_ALIAS = "peartube.personal-state.v1"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128

    /** Non-exportable 256-bit AES-GCM key in AndroidKeyStore, created on first use. */
    fun keystoreKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    /** Returns `[12-byte IV || AES-GCM ciphertext + 128-bit tag]`. */
    fun sealString(plaintext: String, key: SecretKey): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        return cipher.iv + cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
    }

    /** Decrypts sealed bytes, returning `null` if damaged or sealed under a different key. */
    fun openString(bytes: ByteArray, key: SecretKey): String? = runCatching {
        require(bytes.size > IV_BYTES)
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
        String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES), Charsets.UTF_8)
    }.getOrNull()

    fun encodeWatchHistory(history: Map<String, WatchProgress>): String {
        val json = JSONObject()
        history.forEach { (key, progress) -> json.put(key, progress.json()) }
        return json.toString()
    }

    fun decodeWatchHistory(raw: String): Map<String, WatchProgress> = runCatching {
        val json = JSONObject(raw)
        buildMap {
            val keys = json.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                json.optJSONObject(key)?.let { obj ->
                    runCatching { WatchProgress.from(obj) }.getOrNull()?.let { put(key, it) }
                }
            }
        }
    }.getOrDefault(emptyMap())

    /**
     * Merges two watch-history maps: for each entry key, the newer `updatedAt` wins for the
     * resume position, while `furthestMs` always keeps the maximum reached position.
     */
    fun mergeWatchHistory(
        primary: Map<String, WatchProgress>,
        incoming: Map<String, WatchProgress>,
    ): Map<String, WatchProgress> {
        if (incoming.isEmpty()) return primary
        if (primary.isEmpty()) return incoming
        val merged = LinkedHashMap<String, WatchProgress>(primary)
        for ((key, next) in incoming) {
            val cur = merged[key]
            if (cur == null) {
                merged[key] = next
            } else {
                val winner = if (next.updatedAt >= cur.updatedAt) next else cur
                merged[key] = winner.copy(furthestMs = maxOf(cur.furthestMs, next.furthestMs))
            }
        }
        return merged
    }

    /**
     * Merges two recent-watch lists by `id`, keeping the newer `watchedAtMs` while preserving
     * enriched metadata (`genres`, artwork, resume position) from either copy.
     */
    fun mergeRecentWatches(
        primary: List<RecentWatchEntry>,
        incoming: List<RecentWatchEntry>,
        maxItems: Int = RecentWatchStoreLogic.MAX_ITEMS,
    ): List<RecentWatchEntry> {
        if (incoming.isEmpty()) return primary.take(maxItems.coerceAtLeast(1))
        if (primary.isEmpty()) return incoming.sortedByDescending { it.watchedAtMs }.take(maxItems.coerceAtLeast(1))
        val byId = LinkedHashMap<String, RecentWatchEntry>()
        for (item in primary + incoming) {
            val id = item.id.trim()
            if (id.isEmpty() || item.title.isBlank()) continue
            val prev = byId[id]
            if (prev == null) {
                byId[id] = item
            } else {
                val newer = if (item.watchedAtMs >= prev.watchedAtMs) item else prev
                val older = if (newer === item) prev else item
                byId[id] = newer.copy(
                    subtitle = newer.subtitle.ifBlank { older.subtitle },
                    imdbId = newer.imdbId.ifBlank { older.imdbId },
                    entryKey = newer.entryKey.ifBlank { older.entryKey },
                    externalUrl = newer.externalUrl.ifBlank { older.externalUrl },
                    source = newer.source.ifBlank { older.source },
                    backdropUrl = newer.backdropUrl.ifBlank { older.backdropUrl },
                    thumbnailUrl = newer.thumbnailUrl.ifBlank { older.thumbnailUrl },
                    year = newer.year ?: older.year,
                    season = newer.season ?: older.season,
                    episode = newer.episode ?: older.episode,
                    genres = newer.genres.ifEmpty { older.genres },
                    positionMs = if (newer.positionMs > 0L) newer.positionMs else older.positionMs,
                    durationMs = if (newer.durationMs > 0L) newer.durationMs else older.durationMs,
                )
            }
        }
        return byId.values.sortedByDescending { it.watchedAtMs }.take(maxItems.coerceAtLeast(1))
    }
}

/**
 * Canonical Account Sync key and payload formatting for followed Discover creators so Android
 * never double-prefixes `discover:<source>:<source>:<id>` and preserves `channelId` for instant
 * offline restores after app updates or vault unlocks.
 */
object DiscoverAccountKeyLogic {
    /** The external avatar URL to sync or persist, or "" for local path/proxy values. */
    fun normalizeAvatarUrl(raw: String): String {
        val clean = raw.trim()
        val normalized = if (clean.startsWith("//")) "https:$clean" else clean
        if (!normalized.startsWith("https://", ignoreCase = true) &&
            !normalized.startsWith("http://", ignoreCase = true)
        ) {
            return ""
        }
        val host = runCatching { URI(normalized).host }.getOrNull() ?: return ""
        if (isLoopbackAvatarHost(host)) return ""
        return normalized
    }

    private fun isLoopbackAvatarHost(rawHost: String): Boolean {
        val host = rawHost.trim().trim('[', ']').trimEnd('.').lowercase(Locale.ROOT)
        if (host == "localhost" || host.endsWith(".localhost") || host == "peartube.ipc" ||
            host == "0.0.0.0" || host == "::" || host == "::1" ||
            host.startsWith("127.")
        ) {
            return true
        }
        if (host.startsWith("::ffff:")) {
            val mapped = host.removePrefix("::ffff:")
            return mapped.startsWith("127.") || mapped.startsWith("7f")
        }
        return false
    }

    fun resolveChannelId(source: String, id: String, channelId: String = ""): String {
        val explicit = channelId.trim()
        if (explicit.isNotEmpty()) return explicit
        val cleanId = id.trim()
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        if (cleanSource.isNotEmpty() && cleanId.lowercase(Locale.ROOT).startsWith("$cleanSource:")) {
            val stripped = cleanId.substring(cleanSource.length + 1).trim()
            if (stripped.isNotEmpty()) return stripped
        }
        return cleanId
    }

    fun canonicalKey(source: String, id: String, channelId: String = ""): String {
        val cleanSource = source.trim().lowercase(Locale.ROOT).ifBlank { "web" }
        val cleanChannelId = resolveChannelId(cleanSource, id, channelId)
        if (cleanChannelId.isEmpty()) return ""
        return "discover:$cleanSource:$cleanChannelId"
    }

    fun legacyDoublePrefixedKey(source: String, id: String): String? {
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanId = id.trim()
        if (cleanSource.isEmpty() || cleanId.isEmpty()) return null
        val legacy = "discover:$cleanSource:$cleanId"
        val canonical = canonicalKey(cleanSource, cleanId)
        return legacy.takeIf { it != canonical }
    }

    fun buildAccountPayload(
        source: String,
        id: String,
        name: String,
        url: String,
        handle: String,
        channelId: String = "",
        avatarUrl: String = "",
        followedAt: Long = 0L,
        nowMs: Long = System.currentTimeMillis(),
    ): JSONObject {
        val cleanSource = source.trim().lowercase(Locale.ROOT).ifBlank { "web" }
        val resolvedChannelId = resolveChannelId(cleanSource, id, channelId)
        val cleanId = id.trim().ifBlank { if (resolvedChannelId.isNotEmpty()) "$cleanSource:$resolvedChannelId" else url.trim() }
        val cleanAvatarUrl = normalizeAvatarUrl(avatarUrl)
        return JSONObject()
            .put("source", cleanSource)
            .put("id", cleanId)
            .put("name", name)
            .put("url", url)
            .put("handle", handle)
            .apply {
                if (resolvedChannelId.isNotEmpty()) put("channelId", resolvedChannelId)
                if (cleanAvatarUrl.isNotEmpty()) put("avatarUrl", cleanAvatarUrl)
            }
            .put("addedAt", if (followedAt > 0L) followedAt else nowMs)
    }
}
