package com.peartube.shared

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Furthest positions (chapter watched marks) at rest while a vault is set up. They never enter account sync,
 * so they stay in one device-local file sealed with AES-GCM under a non-exportable Android Keystore key. The
 * app reads and writes that file only while the vault is unlocked, and drops the map from memory on lock.
 */
object SealedFurthest {
    const val FILE_NAME = "chapter-furthest.sealed"
    private const val KEY_ALIAS = "peartube.chapter-furthest.v1"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128

    /** The Keystore key, made on first use. It never leaves the secure hardware of this device. */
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

    /** The sealed bytes: a 12-byte IV, then the AES-GCM ciphertext and tag of the JSON map. */
    fun seal(map: Map<String, Long>, key: SecretKey): ByteArray {
        val json = JSONObject()
        for ((k, v) in map) json.put(k, v)
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        return cipher.iv + cipher.doFinal(json.toString().toByteArray(Charsets.UTF_8))
    }

    /** Null when the bytes are damaged or were sealed under another key. */
    fun open(bytes: ByteArray, key: SecretKey): Map<String, Long>? = runCatching {
        require(bytes.size > IV_BYTES)
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
        val json = JSONObject(String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES), Charsets.UTF_8))
        buildMap { for (k in json.keys()) json.optLong(k).takeIf { it > 0L }?.let { put(k, it) } }
    }.getOrNull()

    /** Per key, the further position wins. */
    fun merge(a: Map<String, Long>, b: Map<String, Long>): Map<String, Long> {
        if (b.isEmpty()) return a
        val out = LinkedHashMap(a)
        for ((k, v) in b) if (v > (out[k] ?: 0L)) out[k] = v
        return out
    }
}

/**
 * The sealed map of one device and the raises that have not reached disk yet. [raise] is cheap and safe from any
 * thread. [load], [flush] and [lock] touch disk through [write], so run them in order on one serial context.
 * A failed write keeps the raises pending for the next flush. [lock] writes them before it forgets both maps; if
 * that write fails, it keeps the raises only as AES-GCM bytes under [key] (never as plain values while locked), and
 * the next [load] opens them again.
 */
class SealedFurthestStore(
    private val limit: Int = Int.MAX_VALUE,
    private val key: () -> SecretKey? = { runCatching { SealedFurthest.keystoreKey() }.getOrNull() },
    private val write: (Map<String, Long>) -> Boolean,
) {
    private var saved: Map<String, Long>? = null
    private var pending: Map<String, Long> = emptyMap()
    private var held: ByteArray? = null

    /** The raises a failed lock kept, sealed; null when none. Only the ciphertext stays in memory while locked. */
    val heldWhileLocked: ByteArray? @Synchronized get() = held?.copyOf()

    /** False before the post-unlock [load] and after [lock]. */
    val loaded: Boolean @Synchronized get() = saved != null

    /** The map on disk plus the pending raises, or null when not [loaded]. */
    @Synchronized fun current(): Map<String, Long>? = saved?.let { SealedFurthest.merge(it, pending) }

    @Synchronized fun raise(key: String, ms: Long) {
        if (key.isBlank() || ms <= 0L || ms <= (pending[key] ?: 0L) || ms <= (saved?.get(key) ?: 0L)) return
        pending = pending + (key to ms)
    }

    /**
     * After an unlock: [disk] is what the sealed file holds. The raises a failed lock sealed are pending again; while
     * the key cannot open them they stay sealed for a later load. Returns [current].
     */
    fun load(disk: Map<String, Long>): Map<String, Long> {
        val bytes = synchronized(this) { held }
        val kept = bytes?.let { b -> key()?.let { SealedFurthest.open(b, it) } }
        synchronized(this) {
            if (kept != null && held === bytes) held = null
            saved = disk
            pending = SealedFurthest.merge(kept.orEmpty(), pending)
            return SealedFurthest.merge(disk, pending)
        }
    }

    /** True once every raise so far is on disk. False before [load] or when the write fails. */
    fun flush(): Boolean {
        val base: Map<String, Long>
        val raised: Map<String, Long>
        synchronized(this) {
            base = saved ?: return false
            raised = pending
        }
        if (raised.isEmpty()) return true
        // A raised title moves to the end, so over the limit the title raised longest ago goes first.
        val next = LinkedHashMap(base)
        for ((k, v) in raised) {
            val ms = maxOf(v, next.remove(k) ?: 0L)
            next[k] = ms
        }
        while (next.size > limit) next.remove(next.keys.first())
        if (!write(next)) return false
        synchronized(this) {
            if (saved != null) saved = next
            // Keep only what was raised further while the write ran.
            pending = pending.filter { (k, v) -> v > (raised[k] ?: 0L) }
        }
        return true
    }

    /** History cleared: nothing is pending and the loaded map is empty. The caller deletes the file. */
    @Synchronized fun clear() {
        if (saved != null) saved = emptyMap()
        pending = emptyMap()
        held = null
    }

    /** Forgets the marks of [titles]. The caller does the same to the file. */
    @Synchronized fun forget(titles: Set<String>) {
        saved = saved?.minus(titles)
        pending = pending - titles
    }

    /**
     * Before or at a vault lock: write what is pending, then forget both maps. When that write fails or more raises
     * arrive while it runs, the remaining raises stay only as sealed bytes in memory until the next [load]. If the key
     * cannot seal them either, the new raises are dropped, never kept in plain form, and the lock still goes ahead;
     * bytes held from an earlier lock stay.
     */
    fun lock(): Boolean {
        val ok = flush()
        val left: Map<String, Long>
        val before: ByteArray?
        synchronized(this) {
            left = pending
            before = held
            saved = null
            pending = emptyMap()
        }
        if (left.isEmpty()) return ok
        val k = key()
        val prior = before?.let { b -> k?.let { SealedFurthest.open(b, it) } }.orEmpty()
        val sealed = k?.let { runCatching { SealedFurthest.seal(SealedFurthest.merge(prior, left), it) }.getOrNull() }
        synchronized(this) { held = sealed ?: before }
        return false
    }
}
