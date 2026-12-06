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
