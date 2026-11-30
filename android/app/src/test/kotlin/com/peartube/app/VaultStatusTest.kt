package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class VaultStatusTest {
    @Test
    fun parsesFullVaultStatusAndSlots() {
        val keychainSlot = JSONObject()
            .put("id", "slot-kc-1")
            .put("kind", "keychain")
            .put("label", "Pixel 9 Biometrics")
            .put("createdAt", 1764040000000L)
            .put("kdf", "raw")

        val passkeySlot = JSONObject()
            .put("id", "slot-pk-2")
            .put("kind", "passkey")
            .put("label", "YubiKey 5C")
            .put("createdAt", 1764040005000L)
            .put("kdf", "webauthn-prf")
            .put("salt", "a".repeat(64))
            .put("credentialId", "cred-b64url-id")
            .put("rpId", "peartube.local")

        val passphraseSlot = JSONObject()
            .put("id", "slot-pp-3")
            .put("kind", "passphrase")
            .put("label", "Relay Passphrase")
            .put("createdAt", 1764040010000L)
            .put("kdf", "pbkdf2-sha256")
            .put("salt", "b".repeat(64))
            .put("iterations", 600_000)

        val json = JSONObject()
            .put("configured", true)
            .put("locked", true)
            .put("channelKey", "1".repeat(64))
            .put("ownerPublicKey", "2".repeat(64))
            .put("sealPublicKey", "3".repeat(64))
            .put("pendingCount", 4)
            .put("slots", JSONArray().put(keychainSlot).put(passkeySlot).put(passphraseSlot))

        val status = VaultStatus.from(json)
        assertTrue(status.configured)
        assertTrue(status.locked)
        assertEquals("1".repeat(64), status.channelKey)
        assertEquals("2".repeat(64), status.ownerPublicKey)
        assertEquals("3".repeat(64), status.sealPublicKey)
        assertEquals(4, status.pendingCount)
        assertEquals(3, status.slots.size)

        val first = status.slots[0]
        assertEquals("slot-kc-1", first.id)
        assertEquals("keychain", first.kind)
        assertEquals("Pixel 9 Biometrics", first.label)
        assertEquals("raw", first.kdf)
        assertNull(first.salt)
        assertNull(first.iterations)
        assertNull(first.credentialId)
        assertNull(first.rpId)

        val second = status.slots[1]
        assertEquals("passkey", second.kind)
        assertEquals("a".repeat(64), second.salt)
        assertEquals("cred-b64url-id", second.credentialId)
        assertEquals("peartube.local", second.rpId)

        val third = status.slots[2]
        assertEquals("passphrase", third.kind)
        assertEquals("pbkdf2-sha256", third.kdf)
        assertEquals(600_000, third.iterations)
    }

    @Test
    fun parsesNullAndEmptyVaultStatusDefaults() {
        val fromNull = VaultStatus.from(null)
        assertFalse(fromNull.configured)
        assertFalse(fromNull.locked)
        assertEquals("", fromNull.sealPublicKey)
        assertTrue(fromNull.slots.isEmpty())
        assertEquals(0, fromNull.pendingCount)

        val fromEmpty = VaultStatus.from(JSONObject())
        assertFalse(fromEmpty.configured)
        assertFalse(fromEmpty.locked)
        assertTrue(fromEmpty.slots.isEmpty())
    }

    @Test
    fun parsesSetupAndUnlockResults() {
        val statusJson = JSONObject()
            .put("configured", true)
            .put("locked", false)
            .put("sealPublicKey", "9".repeat(64))
            .put("pendingCount", 0)

        val setup = VaultSetupResult.from(
            JSONObject()
                .put("vmkHex", "ab".repeat(32))
                .put("status", statusJson),
        )
        assertEquals("ab".repeat(32), setup.vmkHex)
        assertTrue(setup.status.configured)
        assertFalse(setup.status.locked)

        val unlock = VaultUnlockResult.from(
            JSONObject()
                .put("status", statusJson)
                .put(
                    "pending",
                    JSONArray().put(
                        JSONObject()
                            .put("ts", 1764040100000L)
                            .put("record", JSONObject().put("type", "watchProgress").put("positionMs", 42_000L)),
                    ),
                ),
        )
        assertTrue(unlock.status.configured)
        assertFalse(unlock.status.locked)
        assertEquals(1, unlock.pending.size)
        assertEquals(42_000L, unlock.pending[0].getJSONObject("record").getLong("positionMs"))
    }

    @Test
    fun scrubsPlaintextMnemonicFromSettingsOnDiskAndPreservesOtherFields() {
        val dir = Files.createTempDirectory("peartube-vault-settings-test").toFile()
        try {
            val original = Settings(
                tracker = "f".repeat(64),
                mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
                sources = listOf(SourceSpec(key = "e".repeat(64), kind = "channel", alias = "Friends")),
                relayThrough = listOf("d".repeat(64)),
                bootstrap = listOf("127.0.0.1:49737"),
                lanDiscovery = false,
                privateRouting = true,
                cacheMaxGb = 25,
            )
            original.save(dir)

            val loadedBefore = Settings.load(dir)
            assertEquals(original.mnemonic, loadedBefore.mnemonic)

            val scrubbed = Settings.scrubMnemonic(dir)
            assertEquals("", scrubbed.mnemonic)
            assertEquals(original.tracker, scrubbed.tracker)
            assertEquals(original.sources, scrubbed.sources)
            assertEquals(original.relayThrough, scrubbed.relayThrough)
            assertEquals(original.bootstrap, scrubbed.bootstrap)
            assertFalse(scrubbed.lanDiscovery)
            assertTrue(scrubbed.privateRouting)
            assertEquals(25, scrubbed.cacheMaxGb)

            val rawJson = JSONObject(File(dir, "settings.json").readText())
            assertFalse(rawJson.has("mnemonic"))

            val loadedAfter = Settings.load(dir)
            assertEquals("", loadedAfter.mnemonic)
            assertEquals(scrubbed, loadedAfter)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun hexEncodingDecodingAndZeroize() {
        val sample = ByteArray(VaultKeychain.VMK_BYTES) { ((it * 7) and 0xFF).toByte() }
        val hex = VaultKeychain.bytesToHex(sample)
        assertEquals(64, hex.length)

        val decoded = VaultKeychain.hexToBytes(hex)
        assertTrue(decoded != null)
        assertArrayEquals(sample, decoded)

        assertNull(VaultKeychain.hexToBytes("xyz"))
        assertNull(VaultKeychain.hexToBytes("abc"))
        assertNull(VaultKeychain.hexToBytes(""))

        VaultKeychain.zeroize(sample)
        assertTrue(sample.all { it == 0.toByte() })
    }

    @Test
    fun forDiskStripsPersonalFieldsWhenVaultConfiguredAndKeepsHardwareKnobs() {
        val dir = Files.createTempDirectory("peartube-vault-fordisk-test").toFile()
        try {
            val full = Settings(
                tracker = "f".repeat(64),
                mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
                sources = listOf(SourceSpec(key = "e".repeat(64), kind = "channel", alias = "Friends")),
                relayThrough = listOf("d".repeat(64)),
                bootstrap = listOf("127.0.0.1:49737"),
                lanDiscovery = false,
                privateRouting = true,
                cacheMaxGb = 25,
            )

            // Unvaulted preserves fields unchanged.
            assertEquals(full, full.forDisk(vaultConfigured = false))

            // Vaulted strips mnemonic, sources, relayThrough, bootstrap while preserving hardware-local knobs.
            val vaultedDisk = full.forDisk(vaultConfigured = true)
            assertEquals("", vaultedDisk.mnemonic)
            assertTrue(vaultedDisk.sources.isEmpty())
            assertTrue(vaultedDisk.relayThrough.isEmpty())
            assertTrue(vaultedDisk.bootstrap.isEmpty())
            assertEquals(full.tracker, vaultedDisk.tracker)
            assertFalse(vaultedDisk.lanDiscovery)
            assertTrue(vaultedDisk.privateRouting)
            assertEquals(25, vaultedDisk.cacheMaxGb)

            vaultedDisk.save(dir)
            val rawJson = JSONObject(File(dir, "settings.json").readText())
            assertFalse(rawJson.has("mnemonic"))
            assertEquals(0, rawJson.getJSONArray("sources").length())
            assertEquals(0, rawJson.getJSONArray("relayThrough").length())
            assertEquals(0, rawJson.getJSONArray("bootstrap").length())

            val reloaded = Settings.load(dir)
            assertEquals(vaultedDisk, reloaded)
        } finally {
            dir.deleteRecursively()
        }
    }
}
