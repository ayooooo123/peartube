//! What the app joins: an optional primary tracker, subscribed channels/trackers,
//! optional blind relays, DHT bootstrap, LAN discovery (on by default on fresh installs),
//! and private routing. Kept in private settings.json, never inside Corestore.

use serde::{Deserialize, Serialize};

use crate::state_file::{load_json_state, save_json_state};
use crate::worker::DATA_DIR;

pub(crate) static SETTINGS_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SourceSpec {
    pub key: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub alias: String,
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
            pip_bound_to_app: false,
        }
    }
}

impl Settings {
    /// Check the current node store and legacy tracker stores before loading personal caches.
    pub fn vault_exists_on_disk(&self) -> bool {
        let trackers = DATA_DIR.join("trackers");
        // Permission errors are not evidence that no vault exists.
        crate::worker::node_storage_dir().join("vault.enc").try_exists().unwrap_or(true)
            || [self.tracker.as_str(), "linked", "default", "local", "desktop"]
                .into_iter()
                .any(|f| !f.is_empty() && trackers.join(f).join("vault.enc").try_exists().unwrap_or(true))
    }

    pub fn has_sources(&self) -> bool {
        !self.tracker.is_empty() || !self.mnemonic.is_empty() || !self.sources.is_empty()
    }

    /// Existing installs with any configured tracker, mnemonic, or followed channel are treated as onboarded.
    pub fn is_onboarded(&self) -> bool {
        self.onboarding_completed || self.has_sources()
    }

    /// JS audit #12: G3-compliant loader using state_file (quarantines corrupt, distinguishes NotFound; propagates Err per G2).
    pub fn load() -> Result<Settings, String> {
        let path = DATA_DIR.join("settings.json");
        match load_json_state(&path) {
            Ok(Some(settings)) => Ok(settings),
            Ok(None) => Ok(Settings::default()),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn save(&self) -> Result<(), String> {
        self.save_for_vault(false)
    }

    /// Saves settings to disk. When `vault_configured` is true, strips all sensitive/synced fields
    /// (`mnemonic`, `sources`, `meta_sources`, `relay_through`, `bootstrap`) so the encrypted Private
    /// Account Autobee (`account-store/`) is the single source of truth on disk.
    pub fn save_for_vault(&self, vault_configured: bool) -> Result<(), String> {
        let _guard = SETTINGS_WRITE.lock().map_err(|_| "Settings lock failed")?;
        let file = DATA_DIR.join("settings.json");
        let to_write = if vault_configured || self.vault_exists_on_disk() {
            Self::require_migrated(&file)?;
            let mut stripped = self.clone();
            stripped.mnemonic.clear();
            stripped.sources.clear();
            stripped.meta_sources.clear();
            stripped.relay_through.clear();
            stripped.bootstrap.clear();
            stripped
        } else {
            let mut clean = self.clone();
            clean.mnemonic.clear();
            clean
        };
        save_json_state(&file, &to_write).map_err(|e| e.to_string())
    }

    pub fn require_migrated(path: &std::path::Path) -> Result<(), String> {
        crate::state_file::check_state_change(path).map_err(|e| e.to_string())?;
        if let Some(old) = load_json_state::<Self>(path).map_err(|e| e.to_string())?
            && (!old.mnemonic.is_empty() || !old.sources.is_empty() || !old.meta_sources.is_empty()
                || !old.relay_through.is_empty() || !old.bootstrap.is_empty())
        {
            return Err("Settings retained until the vault confirms migration.".into());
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
