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

    /// Saves settings to disk, never with a `mnemonic` of its own: words that v0.5.0 left in the file stay there until
    /// [`Settings::settle_phrase`] removes them. When `vault_configured` is true, leaves out the synced fields
    /// (`sources`, `meta_sources`, `relay_through`, `bootstrap`) that the encrypted private account was read to hold.
    /// The rest stays in the file, as it is the only copy.
    pub fn save_for_vault(&self, vault_configured: bool) -> Result<(), String> {
        self.save_in(&DATA_DIR, vault_configured)
    }

    fn save_in(&self, dir: &Path, vault_configured: bool) -> Result<(), String> {
        let mut to_write = if vault_configured { personal_files::strip_for_vault(self) } else { self.clone() };
        to_write.mnemonic = Self::load_from(dir).mnemonic;
        personal_files::save_file(&dir.join("settings.json"), &to_write)
    }

    /// The words leave settings.json once the engine holds that account; else both stay. `settings_account` is what the
    /// engine says of the words in these settings. Returns true when they belong to another account than the saved one.
    pub fn settle_phrase(&mut self, settings_account: &str) -> Result<bool, String> {
        self.settle_phrase_in(&DATA_DIR, settings_account)
    }

    fn settle_phrase_in(&mut self, dir: &Path, settings_account: &str) -> Result<bool, String> {
        if self.mnemonic.is_empty() {
            return Ok(false);
        }
        if !phrase_may_leave(settings_account) {
            return Ok(settings_account == "different");
        }
        let mut disk = Self::load_from(dir);
        if !disk.mnemonic.is_empty() {
            disk.mnemonic.clear();
            personal_files::save_file(&dir.join("settings.json"), &disk)?;
        }
        self.mnemonic.clear();
        Ok(false)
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

pub const DEVICE_HAS_CHANNEL: &str = "This device already has a channel. Link a second device now. If this device still \
                                      has its 12 words, you find them in Settings.";
pub const PHRASE_CONFLICT: &str =
    "The settings hold the 12 words of another channel. PearTube did not use them and kept both.";

/// The engine read that account back from its file, or keeps it as an earlier one.
fn phrase_may_leave(settings_account: &str) -> bool {
    matches!(settings_account, "same" | "kept")
}

pub fn is_account_exists(err: &str) -> bool {
    err.contains("ACCOUNT_EXISTS")
}

/// The engine puts a code first in its text; the person reads a sentence.
pub fn account_error_text(err: String) -> String {
    if is_account_exists(&err) {
        "This device already has a channel. Nothing was changed.".into()
    } else if err.contains("vault_locked") {
        "Unlock PearTube first, then try again. Nothing was changed.".into()
    } else if err.contains("IDENTITY_UNREADABLE") {
        "PearTube cannot read the channel saved on this device. Nothing was changed.".into()
    } else {
        err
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
    fn an_ordinary_save_keeps_the_words_on_disk_and_never_writes_others() {
        let typed = Settings { mnemonic: "typed words".into(), ..Settings::default() };
        for (on_disk, vaulted) in [("old words", false), ("old words", true), ("", false), ("", true)] {
            let dir = settings_with_words(on_disk);
            typed.save_in(&dir.0, vaulted).expect("save");
            assert_eq!(Settings::load_from(&dir.0).mnemonic, on_disk);
        }
    }

    fn settings_with_words(words: &str) -> crate::test_files::TestDir {
        let file = serde_json::json!({ "mnemonic": words }).to_string();
        crate::test_files::TestDir::with("settings.json", file.as_bytes())
    }

    #[test]
    fn words_leave_only_when_the_engine_holds_that_account() {
        for (account, conflict, left) in [
            ("", false, "old words"),
            ("different", true, "old words"),
            ("locked", false, "old words"),
            ("unsaved", false, "old words"),
            ("same", false, ""),
            ("kept", false, ""),
        ] {
            let dir = settings_with_words("old words");
            let mut s = Settings::load_from(&dir.0);
            assert_eq!(s.settle_phrase_in(&dir.0, account), Ok(conflict), "{account}");
            assert_eq!(s.mnemonic, left, "{account}");
            assert_eq!(Settings::load_from(&dir.0).mnemonic, left, "{account}");
        }
    }

    #[test]
    fn a_save_never_writes_over_words_that_it_could_not_read() {
        use std::os::unix::fs::PermissionsExt;
        let good = &br#"{"mnemonic":"old words"}"#[..];
        for (name, bytes, mode) in
            [("healthy", good, 0o600), ("damaged", &good[..good.len() - 1], 0o600), ("no permission", good, 0o000)]
        {
            for fails_at_start in [true, false] {
                let dir = settings_with_words("old words");
                let file = dir.0.join("settings.json");
                let read_before = Settings::load_from(&dir.0);
                std::fs::write(&file, bytes).expect("write");
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).expect("mode");
                let settings = if fails_at_start { Settings::load_from(&dir.0) } else { read_before };
                let saved = settings.save_in(&dir.0, false);
                assert_eq!(saved.is_ok(), name != "no permission", "{name}, at start {fails_at_start}");
                let kept = std::fs::read_dir(&dir.0).expect("list").flatten().any(|entry| {
                    std::fs::set_permissions(entry.path(), std::fs::Permissions::from_mode(0o600)).expect("mode");
                    std::fs::read_to_string(entry.path()).is_ok_and(|text| text.contains("old words"))
                });
                assert!(kept, "{name}, at start {fails_at_start}: the words are gone");
            }
        }
    }

    #[test]
    fn a_refusal_reads_as_a_sentence_without_its_code() {
        for code in ["ACCOUNT_EXISTS", "vault_locked", "IDENTITY_UNREADABLE"] {
            assert!(!account_error_text(format!("{code}: engine text")).contains(code));
        }
        assert_eq!(account_error_text("No network".into()), "No network");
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
