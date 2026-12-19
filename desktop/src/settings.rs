//! What the app joins: an optional primary tracker, subscribed channels/trackers,
//! optional blind relays, DHT bootstrap, LAN discovery (on by default on fresh installs),
//! and private routing. Kept in private settings.json, never inside Corestore.

use serde::{Deserialize, Serialize};
use ring::{aead, hkdf, rand::{SecureRandom, SystemRandom}};
use std::io::{BufWriter, Write};
use std::os::unix::fs::OpenOptionsExt;

use crate::worker::DATA_DIR;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SourceSpec {
    pub key: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub alias: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccountMigration {
    Replace,
    Import,
    MergeWithoutUploads,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMigration {
    pub choice: AccountMigration,
    pub source: String,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<ImportSnapshot>,
}

// Seal the original upload channel together with the original library. The
// pending marker cannot carry this identifier across a vaulted restart.
#[derive(Serialize, Deserialize)]
pub struct ImportPayload<T> {
    pub source: String,
    pub library: T,
}

// The snapshot and consent share one atomic settings write. Never put
// plaintext activity from a configured vault into settings.json.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum ImportSnapshot {
    Local(String),
    Sealed { nonce: [u8; 12], ciphertext: Vec<u8> },
}

impl ImportSnapshot {
    fn key() -> Result<aead::LessSafeKey, String> {
        let mut vmk = crate::keychain::load_key("Authorize the pending PearTube account import")?;
        if vmk.len() != 64 || !vmk.iter().all(u8::is_ascii_hexdigit) {
            crate::keychain::zeroize_bytes(&mut vmk);
            return Err("Invalid vault key. Unlock the original account and retry.".into());
        }
        let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, b"PearTube Mac account import v1");
        let prk = salt.extract(&vmk);
        crate::keychain::zeroize_bytes(&mut vmk);
        let key = prk.expand(&[b"snapshot"], &aead::AES_256_GCM).map_err(|_| "Cannot protect the account import")?;
        Ok(aead::LessSafeKey::new(key.into()))
    }

    pub fn capture(data: &ImportPayload<impl Serialize>, vaulted: bool) -> Result<Self, String> {
        Self::capture_with_key(data, vaulted.then(Self::key).transpose()?)
    }

    fn capture_with_key(data: &ImportPayload<impl Serialize>, key: Option<aead::LessSafeKey>) -> Result<Self, String> {
        let json = serde_json::to_string(data).map_err(|e| e.to_string())?;
        let Some(key) = key else {
            return Ok(Self::Local(json));
        };
        let mut nonce = [0; 12];
        SystemRandom::new().fill(&mut nonce).map_err(|_| "Cannot protect the account import")?;
        let mut ciphertext = json.into_bytes();
        key.seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::empty(),
            &mut ciphertext,
        ).map_err(|_| "Cannot protect the account import")?;
        Ok(Self::Sealed { nonce, ciphertext })
    }

    pub fn restore<T: serde::de::DeserializeOwned>(&self) -> Result<ImportPayload<T>, String> {
        self.restore_with_key(Self::key)
    }

    fn restore_with_key<T: serde::de::DeserializeOwned>(
        &self,
        key: impl FnOnce() -> Result<aead::LessSafeKey, String>,
    ) -> Result<ImportPayload<T>, String> {
        match self {
            Self::Local(json) => serde_json::from_str(json),
            Self::Sealed { nonce, ciphertext } => {
                let mut bytes = ciphertext.clone();
                let plaintext = key()?.open_in_place(
                    aead::Nonce::assume_unique_for_key(*nonce),
                    aead::Aad::empty(),
                    &mut bytes,
                ).map_err(|_| "Cannot unlock the saved account import")?;
                let decoded = serde_json::from_slice(plaintext);
                crate::keychain::zeroize_bytes(&mut bytes);
                decoded
            }
        }.map_err(|_| "Cannot read the saved account import".to_string())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Primary channel key, 64 hex characters. May be empty when `sources` or `mnemonic` is set.
    pub tracker: String,
    /// Optional 12/24-word recovery phrase linking this Mac as an authorized multi-device writer.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub mnemonic: String,
    /// Followed channels (`kind: "channel"`).
    pub sources: Vec<SourceSpec>,
    /// Blind relay keys, for peers behind two randomized NATs.
    pub relay_through: Vec<String>,
    /// DHT bootstrap nodes as host:port; empty means the public DHT.
    pub bootstrap: Vec<String>,
    /// Find relays and peers on the local network over mDNS.
    pub lan_discovery: bool,
    /// Route peer connections over 2-hop encrypted guard circuits.
    pub private_routing: bool,
    /// Playback cache ceiling in GB, kept to help the network. `0` = unlimited.
    pub cache_max_gb: u32,
    /// Subscribed P2P metadata channels (`peartube://meta/<64hex>` URIs or 64-hex keys).
    #[serde(default)]
    pub meta_sources: Vec<String>,
    /// Block all clearnet metadata/artwork lookups (Cinemeta, Metahub, iTunes, YouTube typeahead).
    #[serde(default)]
    pub p2p_only_metadata: bool,
    /// Opt-in to seeding full metadata and artwork shards for subscribed metadata channels.
    #[serde(default)]
    pub seed_full_metadata: bool,
    /// True once the user finished first-run onboarding (either started a new channel or linked a device).
    #[serde(default)]
    pub onboarding_completed: bool,
    /// The engine may have replaced its identity, but the new settings are not committed yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub link_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_migration: Option<PendingMigration>,
    /// When true, the PiP mini-player stays docked/bound inside the main PearTube window instead of
    /// floating as a separate macOS window.
    #[serde(default)]
    pub pip_bound_to_app: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            tracker: String::new(),
            mnemonic: String::new(),
            sources: Vec::new(),
            relay_through: Vec::new(),
            bootstrap: Vec::new(),
            lan_discovery: true,
            private_routing: false,
            cache_max_gb: 10,
            meta_sources: Vec::new(),
            p2p_only_metadata: false,
            seed_full_metadata: false,
            onboarding_completed: false,
            link_pending: false,
            pending_migration: None,
            pip_bound_to_app: false,
        }
    }
}

impl Settings {
    pub fn has_sources(&self) -> bool {
        !self.tracker.is_empty() || !self.mnemonic.is_empty() || !self.sources.is_empty()
    }

    /// Existing installs with any configured tracker, mnemonic, or followed channel are treated as onboarded.
    pub fn is_onboarded(&self) -> bool {
        !self.link_pending && (self.onboarding_completed || self.has_sources())
    }

    /// A missing choice in an interrupted older install must ask again. The
    /// catalog has already been closed, so its size says nothing about consent.
    pub fn migration_for_link(&self, local_items: usize, target: &str) -> Option<AccountMigration> {
        if self.link_pending {
            let pending = self.pending_migration.as_ref()?;
            // A phrase has no verified channel before startup. Two unknown
            // destinations cannot establish consent for the same account.
            (!target.is_empty()
                && pending.target.eq_ignore_ascii_case(target)
                && (pending.choice == AccountMigration::Replace || pending.snapshot.is_some()))
                .then_some(pending.choice)
        } else {
            (local_items == 0).then_some(AccountMigration::MergeWithoutUploads)
        }
    }

    /// The worker can replace identity.json or vault.enc before start returns.
    /// On interruption, require an explicit link rather than opening the old
    /// tracker with whichever identity reached disk.
    pub fn begin_account_switch(&mut self, vaulted: bool, migration: PendingMigration) -> Result<(), String> {
        let previous = (self.link_pending, self.pending_migration.replace(migration));
        self.link_pending = true;
        if let Err(err) = self.save_for_vault(vaulted) {
            (self.link_pending, self.pending_migration) = previous;
            return Err(err);
        }
        Ok(())
    }

    pub fn load() -> Settings {
        std::fs::read(DATA_DIR.join("settings.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Settings>(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) -> Result<(), String> {
        self.save_for_vault(false)
    }

    /// Keep vault-backed activity out of the plaintext settings file.
    fn for_disk(&self, vault_configured: bool) -> Result<Self, String> {
        let mut stripped = self.clone();
        stripped.mnemonic.clear();
        if vault_configured {
            stripped.sources.clear();
            stripped.meta_sources.clear();
            stripped.relay_through.clear();
            stripped.bootstrap.clear();
            // Never reopen plaintext history on a cold retry of an encrypted account.
            if let Some(pending) = stripped.pending_migration.as_mut() {
                if matches!(pending.snapshot, Some(ImportSnapshot::Local(_))) {
                    return Err("Unlock your vault before restarting this account import.".into());
                }
                pending.source.clear();
            }
        }
        Ok(stripped)
    }

    pub fn save_for_vault(&self, vault_configured: bool) -> Result<(), String> {
        let to_write = self.for_disk(vault_configured)?;
        let file = DATA_DIR.join("settings.json");
        let tmp = file.with_extension("json.tmp");
        std::fs::create_dir_all(&*DATA_DIR).map_err(|err| err.to_string())?;
        let file_out = std::fs::OpenOptions::new()
            .create(true).truncate(true).write(true).mode(0o600)
            .open(&tmp).map_err(|e| e.to_string())?;
        let mut output = BufWriter::new(file_out);
        if self.link_pending {
            serde_json::to_writer(&mut output, &to_write)
        } else {
            serde_json::to_writer_pretty(&mut output, &to_write)
        }.map_err(|e| e.to_string())?;
        output.flush().map_err(|e| e.to_string())?;
        if self.link_pending {
            output.get_ref().sync_all().map_err(|e| e.to_string())?;
        }
        std::fs::rename(&tmp, &file).map_err(|err| err.to_string())?;
        if self.link_pending {
            std::fs::File::open(&*DATA_DIR).and_then(|f| f.sync_all()).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn format_sources(&self) -> String {
        self.sources.iter().map(|s| s.key.as_str()).collect::<Vec<_>>().join("\n")
    }

    pub fn add_or_update_source(&mut self, mut spec: SourceSpec) {
        spec.kind = "channel".to_string();
        if self.tracker == spec.key {
            return;
        }
        if let Some(existing) = self.sources.iter_mut().find(|s| s.key == spec.key) {
            existing.kind = "channel".to_string();
            if !spec.alias.is_empty() {
                existing.alias = spec.alias;
            }
        } else {
            self.sources.push(spec);
        }
    }

    /// Add a P2P metadata source key (lowercased, deduplicated against both raw keys and
    /// `peartube://meta/<key>` URIs). Returns `true` if a new entry was added.
    pub fn add_meta_source(&mut self, raw: &str) -> bool {
        let lower = raw.trim().to_ascii_lowercase();
        let key = lower
            .strip_prefix("peartube://meta/")
            .and_then(|rest| rest.split(['?', '#', '/']).next())
            .unwrap_or(lower.as_str())
            .to_string();
        if key.is_empty() {
            return false;
        }
        let exists = self.meta_sources.iter().any(|existing| {
            let e = existing.trim().to_ascii_lowercase();
            let existing_key = e
                .strip_prefix("peartube://meta/")
                .and_then(|rest| rest.split(['?', '#', '/']).next())
                .unwrap_or(e.as_str());
            existing_key == key
        });
        if exists {
            return false;
        }
        self.meta_sources.push(key);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_v050_settings_json_deserializes_with_meta_defaults() {
        let legacy = r#"{
            "tracker": "",
            "sources": [{ "key": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "kind": "channel" }],
            "relayThrough": [],
            "bootstrap": [],
            "lanDiscovery": true,
            "privateRouting": false,
            "cacheMaxGb": 25
        }"#;
        let parsed: Settings = serde_json::from_str(legacy).expect("legacy settings.json");
        assert_eq!(parsed.cache_max_gb, 25);
        assert!(parsed.lan_discovery);
        assert!(!parsed.private_routing);
        assert!(parsed.meta_sources.is_empty());
        assert!(!parsed.p2p_only_metadata);
        assert!(!parsed.seed_full_metadata);
        assert!(!parsed.pip_bound_to_app);
    }

    #[test]
    fn interrupted_account_switch_cannot_reopen_old_settings_with_new_identity() {
        let pending = Settings {
            tracker: "a".repeat(64),
            onboarding_completed: true,
            link_pending: true,
            ..Settings::default()
        };
        let persisted = serde_json::to_vec(&pending).unwrap();
        let mut restarted: Settings = serde_json::from_slice(&persisted).unwrap();
        assert!(!restarted.is_onboarded(), "starting A could write to B's persisted identity");
        restarted.tracker = "b".repeat(64);
        restarted.link_pending = false;
        assert!(restarted.is_onboarded());
    }

    #[test]
    fn vaulted_import_retries_the_original_upload_channel_after_restart() {
        let key = || aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, &[7; 32]).unwrap());
        let source = "a".repeat(64);
        let data = ImportPayload { source: source.clone(), library: ["creator-a"] };
        let pending = Settings {
            link_pending: true,
            pending_migration: Some(PendingMigration {
                source: source.clone(), target: "b".repeat(64), choice: AccountMigration::Import,
                snapshot: Some(ImportSnapshot::capture_with_key(&data, Some(key())).unwrap()),
            }),
            ..Settings::default()
        };
        let disk = serde_json::to_string(&pending.for_disk(true).unwrap()).unwrap();
        assert!(!disk.contains(&source));
        assert!(!disk.contains("creator-a"));
        let restarted: Settings = serde_json::from_str(&disk).unwrap();
        let intent = restarted.pending_migration.unwrap();
        assert!(intent.source.is_empty());
        let retry = intent.snapshot.unwrap().restore_with_key::<Vec<String>>(|| Ok(key())).unwrap();
        assert_eq!(retry.library, ["creator-a"]);
        let report = serde_json::json!({"failed":0, "importedChannel":source});
        crate::pairing::verify_upload_import(&report, &retry.source).unwrap();
    }

    #[test]
    fn an_empty_catalog_after_restart_does_not_change_migration_consent() {
        let mut settings = Settings { link_pending: true, ..Settings::default() };
        assert_eq!(settings.migration_for_link(0, "b"), None, "ask again for legacy pending links");
        for choice in [AccountMigration::Replace, AccountMigration::Import] {
            settings.pending_migration = Some(PendingMigration {
                choice,
                source: "a".into(),
                target: "b".into(),
                snapshot: Some(ImportSnapshot::capture(&ImportPayload {
                    source: "a".into(), library: ["creator-a"],
                }, false).unwrap()),
            });
            let restarted: Settings = serde_json::from_slice(&serde_json::to_vec(&settings).unwrap()).unwrap();
            assert_eq!(restarted.migration_for_link(0, "b"), Some(choice));
            assert_eq!(restarted.migration_for_link(0, "c"), None, "consent does not cover a different invite");
            settings.pending_migration.as_mut().unwrap().target.clear();
            assert_eq!(settings.migration_for_link(0, ""), None, "a new phrase must ask again");
        }
    }

    #[test]
    fn p2p_metadata_settings_round_trip_camel_case() {
        let s = Settings {
            meta_sources: vec![
                "peartube://meta/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string(),
            ],
            p2p_only_metadata: true,
            seed_full_metadata: true,
            pip_bound_to_app: true,
            ..Settings::default()
        };
        let json = serde_json::to_string(&s).expect("serialize");
        assert!(json.contains("\"metaSources\""));
        assert!(json.contains("\"p2pOnlyMetadata\":true"));
        assert!(json.contains("\"seedFullMetadata\":true"));
        assert!(json.contains("\"pipBoundToApp\":true"));
        let decoded: Settings = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded, s);
    }

    #[test]
    fn add_meta_source_lowercases_and_deduplicates_without_touching_sources() {
        let key_upper = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";
        let key_lower = key_upper.to_ascii_lowercase();
        let mut s = Settings::default();
        assert!(!s.add_meta_source("   "));
        assert!(s.add_meta_source(key_upper));
        assert_eq!(s.meta_sources, vec![key_lower.clone()]);
        assert!(s.sources.is_empty());
        // Duplicate bare key or URI form is ignored.
        assert!(!s.add_meta_source(&key_lower));
        assert!(!s.add_meta_source(&format!("peartube://meta/{key_upper}?name=Lumen")));
        assert_eq!(s.meta_sources.len(), 1);
    }
}
