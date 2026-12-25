//! What the app joins: an optional primary tracker, subscribed channels/trackers,
//! optional blind relays, DHT bootstrap, LAN discovery (on by default on fresh installs),
//! and private routing. Kept in private settings.json, never inside Corestore.

use serde::{Deserialize, Serialize};

use std::path::Path;

use crate::personal_files;
use crate::worker::DATA_DIR;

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
    /// The network settings and metadata channels are from before a link to another account. Only a change by the user
    /// sends them to that account.
    #[serde(default)]
    pub from_before_link: bool,
    /// The user did not add the history and follows of this Mac to the account it linked to, so no later pass does.
    #[serde(default)]
    pub history_stays_here: bool,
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
            from_before_link: false,
            history_stays_here: false,
        }
    }
}

impl Settings {
    pub fn has_sources(&self) -> bool {
        !self.tracker.is_empty() || !self.mnemonic.is_empty() || !self.sources.is_empty()
    }

    /// Existing installs with any configured tracker, mnemonic, or followed channel are treated as onboarded.
    pub fn is_onboarded(&self) -> bool {
        self.onboarding_completed || self.has_sources()
    }

    pub fn load() -> Settings {
        Self::load_from(&DATA_DIR)
    }

    fn load_from(dir: &Path) -> Settings {
        personal_files::load_file(&dir.join("settings.json")).unwrap_or_default()
    }

    pub fn save(&self) -> Result<(), String> {
        self.save_for_vault(false)
    }

    /// Saves settings to disk, never with the `mnemonic`. When `vault_configured` is true, leaves out the synced fields
    /// (`sources`, `meta_sources`, `relay_through`, `bootstrap`) that the encrypted private account was read to hold.
    /// The rest stays in the file, as it is the only copy.
    pub fn save_for_vault(&self, vault_configured: bool) -> Result<(), String> {
        self.save_in(&DATA_DIR, vault_configured)
    }

    fn save_in(&self, dir: &Path, vault_configured: bool) -> Result<(), String> {
        let to_write = if vault_configured {
            personal_files::strip_for_vault(self)
        } else {
            let mut clean = self.clone();
            clean.mnemonic.clear();
            clean
        };
        personal_files::save_file(&dir.join("settings.json"), &to_write)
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

    const V050: &[u8] = include_bytes!("../tests/fixtures/v0.5.0/mac-settings.json");

    #[test]
    fn a_settings_file_that_fails_to_load_is_kept() {
        crate::test_files::check_failed_loads("settings.json", V050, |dir| {
            let _ = Settings::load_from(dir).save_in(dir, false);
        });
    }

    #[test]
    fn follows_of_v050_outlive_a_load_and_a_save() {
        let dir = crate::test_files::TestDir::with("settings.json", V050);
        Settings::load_from(&dir.0).save_in(&dir.0, false).expect("save");
        let saved = Settings::load_from(&dir.0);
        assert_eq!(saved.tracker, "cd".repeat(32));
        assert_eq!(saved.sources.len(), 1);
        assert_eq!(saved.sources[0].alias, "Old follow");
    }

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
