//! The P2P worker: the relay's own core, reached in newline-delimited JSON.
//! The default build runs `worklet/worker.js` in a Bare worklet (bare-kit) over
//! its IPC pipes; `--features engine-rust` runs the same lines in the pinned
//! peartube-native engine through its C ABI (peartube_native.h). worker.js
//! documents the messages.

use std::collections::HashMap;
use std::ffi::c_void;
#[cfg(not(feature = "engine-rust"))]
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::Duration;

use bare_rpc::{BoxFuture, CancelSignal, Options as RpcOptions, OutgoingStream, RemoteError, Rpc};
use bytes::Bytes;
use futures_channel::{mpsc, oneshot};
use parking_lot::Mutex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc as tokio_mpsc;

use crate::engine_folders::{self, NotTaken};
use crate::ipc_hrpc::{HrpcClient, HrpcHandler, into_router};
use crate::ipc_schema::peartube_ipc::{
    ArtGetReq, ArtGetRes, ControlReq, ControlRes, EventMsg, MediaCloseReq, MediaOpenReq,
    MediaOpenRes, MediaReadReq, OkRes,
};
use crate::settings::{Settings, SourceSpec};

// worklet/worker.js packed by build.rs with bare-pack.
#[cfg(not(feature = "engine-rust"))]
static BUNDLE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/worker.bundle"));

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteTraffic {
    pub peers: u64,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    #[serde(deserialize_with = "whole_bytes")]
    pub down_bps: u64,
    #[serde(deserialize_with = "whole_bytes")]
    pub up_bps: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
pub struct TrafficRoutes {
    #[serde(rename = "private")]
    pub private_route: RouteTraffic,
    #[serde(rename = "public")]
    pub public_route: RouteTraffic,
    pub lan: RouteTraffic,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub key: String,
    pub kind: String,
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub primary: bool,
    #[serde(default)]
    pub writable: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredSource {
    pub key: String,
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub via: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reciprocity {
    #[serde(default)]
    pub tier: String,
    #[serde(default)]
    pub seeded_bytes: u64,
    #[serde(default)]
    pub contributing_peers: u64,
    #[serde(default)]
    pub ratio: f64,
    #[serde(default)]
    pub inflight_max: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub tracker: String,
    #[serde(default)]
    pub channel: String,
    pub writer: String,
    #[serde(default)]
    pub writable: bool,
    pub blobs: String,
    pub blob_bytes: u64,
    #[serde(default)]
    pub cached_bytes: u64,
    #[serde(default)]
    pub cache_max_bytes: u64,
    pub peers: u64,
    pub lan_peers: u64,
    #[serde(default, deserialize_with = "whole_bytes")]
    pub down_bps: u64,
    #[serde(default, deserialize_with = "whole_bytes")]
    pub up_bps: u64,
    #[serde(default)]
    pub rx_bytes: u64,
    #[serde(default)]
    pub tx_bytes: u64,
    pub routes: TrafficRoutes,
    #[serde(default)]
    pub inflight_blocks: u64,
    #[serde(default)]
    pub rtt: u64,
    #[serde(default)]
    pub retransmits: u64,
    pub lan: Option<String>,
    #[serde(default)]
    pub api_url: Option<String>,
    #[serde(default)]
    pub sources: Vec<SourceInfo>,
    #[serde(default)]
    pub discovered_sources: Vec<DiscoveredSource>,
    #[serde(default)]
    pub reciprocity: Reciprocity,
}

/// Track metadata carried on music entries (`music: { title, artist }`).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MusicMeta {
    pub title: Option<String>,
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mbid: Option<String>,
    #[serde(rename = "dzAlbum", default, skip_serializing_if = "Option::is_none")]
    pub dz_album: Option<String>,
}

/// One tracker or channel entry, matching `/v1/search` results.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub key: String,
    pub id: String,
    pub title: String,
    pub size: u64,
    pub sha256: String,
    pub local: bool,
    #[serde(default)]
    pub cached_bytes: u64,
    #[serde(rename = "private", default)]
    pub is_private: bool,
    #[serde(default)]
    pub epoch: u64,
    #[serde(default)]
    pub locked: bool,
    pub stream_url: String,
    /// `settled` once the engine looked for peers that hold the file; before that `playable` can still change.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub swarm_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playable: Option<bool>,
    #[serde(default)]
    pub magnet_url: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub source_kind: String,
    #[serde(default)]
    pub season: Option<u32>,
    #[serde(default)]
    pub episode: Option<u32>,
    #[serde(default)]
    pub series_key: String,
    #[serde(default)]
    pub base_title: String,
    #[serde(default)]
    pub year: Option<String>,
    #[serde(default)]
    pub download_url: Option<String>,
    #[serde(default)]
    pub music: Option<MusicMeta>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriterInfo {
    pub key: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub alias: String,
    #[serde(rename = "self", default)]
    pub self_device: bool,
}

impl WriterInfo {
    /// The name the user gave the device. The engine calls the first device `primary` until it has one.
    pub fn custom_alias(&self) -> Option<&str> {
        Some(self.alias.as_str()).filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case("primary"))
    }

    pub fn name(&self) -> String {
        match self.custom_alias() {
            Some(alias) => alias.to_string(),
            None if self.self_device => "This device".to_string(),
            None => format!("Device ({})", &self.key[..self.key.len().min(6)]),
        }
    }

    /// What a device list says beside the name. Devices are equal, so a role never shows. Old channels can hold `mod`
    /// and `writer` records of other people: they must not look like a full device.
    pub fn note(&self) -> &'static str {
        let this_device = self.self_device && self.custom_alias().is_some();
        match (this_device, self.role.eq_ignore_ascii_case("owner")) {
            (true, true) => "This device",
            (true, false) => "This device · Limited access",
            (false, true) => "",
            (false, false) => "Limited access",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityInfo {
    #[serde(default)]
    pub channel: String,
    #[serde(default)]
    pub writer: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub writable: bool,
    #[serde(default)]
    pub mnemonic_set: bool,
    #[serde(default)]
    pub vault_configured: bool,
    #[serde(default)]
    pub vault_locked: bool,
    #[serde(default)]
    pub mnemonic: String,
    #[serde(default)]
    pub writers: Vec<WriterInfo>,
    #[serde(default)]
    pub epoch: u64,
    #[serde(default)]
    pub access_uri: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VaultSlotInfo {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub created_at: u64,
    pub kdf: String,
    pub salt: Option<String>,
    pub iterations: Option<u64>,
    pub credential_id: Option<String>,
    pub rp_id: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VaultStatus {
    pub configured: bool,
    pub locked: bool,
    pub channel_key: String,
    pub owner_public_key: String,
    pub seal_public_key: String,
    pub slots: Vec<VaultSlotInfo>,
    pub pending_count: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VaultSetupResult {
    pub vmk_hex: String,
    pub status: VaultStatus,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VaultUnlockResult {
    pub status: VaultStatus,
    pub pending: Vec<Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VaultSealResult {
    pub queued: bool,
    pub pending_count: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountSyncStatus {
    pub open: bool,
    pub writable: bool,
    pub blind_mirror: bool,
    pub account_key: String,
    #[serde(alias = "peers")]
    pub authenticated_peers: u64,
    pub record_count: u64,
    pub last_sync_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountState {
    pub sources: Vec<Value>,
    pub meta_sources: Vec<Value>,
    pub watch_history: HashMap<String, Value>,
    pub music_state: Option<Value>,
    pub discover_creators: Vec<Value>,
    pub access_keys: HashMap<String, Value>,
    pub soulseek: Option<Value>,
    pub visited_shelves: Vec<Value>,
    pub network_prefs: Option<Value>,
    #[serde(default)]
    pub external_config: Option<Value>,
    #[serde(default)]
    pub album_art: HashMap<String, Value>,
    pub raw: HashMap<String, Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountSourceAdd {
    pub key: String,
    pub kind: String,
    pub alias: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountSourceAliasUpdate {
    pub key: String,
    pub alias: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountSourcesPlan {
    pub add: Vec<AccountSourceAdd>,
    pub update_alias: Vec<AccountSourceAliasUpdate>,
    pub remove: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountWatchPut {
    pub entry_key: String,
    pub key: String,
    pub id: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountWatchHistoryPlan {
    pub put: Vec<AccountWatchPut>,
    pub remove: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountMusicStatePlan {
    pub track_key: String,
    pub queue_keys: Vec<String>,
    pub order: Vec<usize>,
    pub index: usize,
    pub position_ms: u64,
    pub source_label: String,
    pub shuffle: bool,
    pub repeat_mode: String,
    pub paused_for_video: bool,
    pub finished: bool,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountMusicMergePlan {
    pub apply: Option<AccountMusicStatePlan>,
    pub deferred: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountDiscoverFollow {
    pub source: String,
    pub id: String,
    pub name: String,
    pub url: String,
    pub handle: String,
    pub added_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountDiscoverRemove {
    pub key: String,
    pub source: String,
    pub id: String,
    pub url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountDiscoverCreatorsPlan {
    pub follow: Vec<AccountDiscoverFollow>,
    pub remove: Vec<AccountDiscoverRemove>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountAccessKeyAdd {
    pub id: String,
    pub channel: String,
    pub epoch: u64,
    pub key: String,
    pub pass_uri: String,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountAccessKeysPlan {
    pub add: Vec<AccountAccessKeyAdd>,
    pub remove: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountSoulseekApply {
    pub username: String,
    pub password: Option<String>,
    pub server: String,
    pub share_public_music: bool,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountSoulseekPlan {
    pub apply: Option<AccountSoulseekApply>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountVisitedShelf {
    pub peer: String,
    pub label: String,
    pub visited_at: u64,
    pub track_count: Option<usize>,
    pub folder_count: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountVisitedShelvesPlan {
    pub list: Vec<AccountVisitedShelf>,
    pub changed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountNetworkPrefsApply {
    pub private_routing: bool,
    pub relay_through: Vec<String>,
    pub bootstrap: Vec<String>,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountNetworkPrefsPlan {
    pub apply: Option<AccountNetworkPrefsApply>,
    pub restart_needed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountMergePlan {
    pub sources: AccountSourcesPlan,
    pub meta_sources: Vec<Value>,
    pub watch_history: AccountWatchHistoryPlan,
    pub music_state: AccountMusicMergePlan,
    pub discover_creators: AccountDiscoverCreatorsPlan,
    pub access_keys: AccountAccessKeysPlan,
    pub soulseek: AccountSoulseekPlan,
    pub visited_shelves: AccountVisitedShelvesPlan,
    pub network_prefs: AccountNetworkPrefsPlan,
    pub album_art: HashMap<String, Value>,
    /// The newest Clear History in this Mac's own time, 0 when there is none.
    pub watch_cleared_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PairPendingRequest {
    pub request_id: String,
    pub device_name: String,
    pub sas_code: String,
    #[serde(alias = "writerKey")]
    pub channel_writer_key: String,
    #[serde(default)]
    pub peer_key: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PairJoining {
    pub sas_code: String,
    pub device_name: String,
    pub started_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PairStatus {
    pub active: bool,
    pub session_id: String,
    pub uri: String,
    pub code: String,
    pub expires_at: u64,
    pub pending_request: Option<PairPendingRequest>,
    pub joining: Option<PairJoining>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecoveryPhraseDraft {
    pub mnemonic: String,
    pub channel_key: String,
    pub account_key: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PairJoinResult {
    pub paired: bool,
    pub sas_code: String,
    pub master_seed: String,
    pub mnemonic: String,
    pub channel_key: String,
    pub account_key: String,
    pub inviter_name: String,
    pub reopen_needed: bool,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUriResult {
    pub action: String,
    #[serde(default)]
    pub source: Option<SourceInfo>,
    #[serde(default)]
    pub entry: Option<Entry>,
    #[serde(default)]
    pub receiver: Option<Value>,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub epoch: Option<u64>,
    #[serde(default)]
    pub key: Option<String>,
}

/// One global search row (src/search.js): a file a relay this app does not follow holds whole. Play it with `open_uri`.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GlobalHit {
    pub key: String,
    pub id: String,
    pub title: String,
    pub size: u64,
    pub relays: u32,
    pub magnet_url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastReceiver {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub public_key: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub paired: bool,
    #[serde(default)]
    pub p2p: bool,
    /// A receiver from before the cast channel: shown, never dialed.
    #[serde(default)]
    pub current: Option<bool>,
    #[serde(default)]
    pub auth: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastTrack {
    pub stream: i32,
    pub kind: String,
    #[serde(default)]
    pub codec: String,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastEntryMeta {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub sha256: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastPlaybackState {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub entry: Option<CastEntryMeta>,
    #[serde(default)]
    pub position_ms: u64,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub playing: bool,
    #[serde(default)]
    pub buffering: bool,
    #[serde(default)]
    pub ended: bool,
    #[serde(default)]
    pub p2p_peers: u64,
    #[serde(default)]
    pub cached_bytes: u64,
    #[serde(default)]
    pub seeding: bool,
    #[serde(default)]
    pub tracks: Vec<CastTrack>,
    #[serde(default)]
    pub audio: Option<i32>,
    #[serde(default)]
    pub subtitle: Option<i32>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastSession {
    pub receiver_id: String,
    pub receiver_name: String,
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub state: CastPlaybackState,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiverInfo {
    pub device_id: String,
    pub name: String,
    #[serde(default)]
    pub public_key: String,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub pair_code: String,
    #[serde(default)]
    pub pairing_uri: String,
    #[serde(default)]
    pub auth_required: bool,
    #[serde(default)]
    pub api_url: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastStatus {
    #[serde(default)]
    pub receivers: Vec<CastReceiver>,
    #[serde(default)]
    pub session: Option<CastSession>,
    #[serde(default)]
    pub receiver_mode: Option<ReceiverInfo>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiverCommand {
    #[serde(default)]
    pub seq: u64,
    pub action: String,
    #[serde(default)]
    pub entry: Option<CastEntryMeta>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub stream_url: Option<String>,
    #[serde(default)]
    pub http_stream_url: Option<String>,
    #[serde(default)]
    pub start_position_ms: u64,
    #[serde(default)]
    pub position_ms: Option<u64>,
    #[serde(default)]
    pub delta_ms: Option<i64>,
    #[serde(default)]
    pub stream: Option<i32>,
}

#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// A tracker, channel, or peer set changed.
    Update,
    /// The followed channels changed (the node's own channel excluded), as settings.json stores them.
    Sources(Vec<SourceSpec>),
    /// Cast receivers, remote session, or local TV receiver metadata changed.
    Cast(CastStatus),
    /// Encrypted vault lock/unlock or slot configuration changed.
    Vault(VaultStatus),
    /// Remote or local Account Sync Autobee state updated.
    Account,
    /// Ephemeral device pairing session or pending approval status changed.
    Pair(PairStatus),
    /// A remote sender pushed a playback command into our local TV Receiver mode.
    ReceiverCommand(ReceiverCommand),
    /// The worker hit an uncaught error.
    Fatal(String),
    /// The engine stopped; no more replies will come.
    Exited,
}

unsafe extern "C" {
    fn malloc_zone_pressure_relief(zone: *mut c_void, goal: usize) -> usize;
}

type Reply = Result<Value, String>;

/// State shared with the HRPC event handler and engine I/O threads.
#[derive(Default)]
struct Shared {
    subscribers: Mutex<Vec<mpsc::UnboundedSender<Event>>>,
}

/// Handles server-pushed `workerEvent` notifications from the engine.
struct WorkerEventHandler {
    shared: Arc<Shared>,
}

impl HrpcHandler for WorkerEventHandler {
    fn on_media_open(&self, _req: MediaOpenReq, _cancel: CancelSignal) -> BoxFuture<'static, Result<MediaOpenRes, RemoteError>> {
        Box::pin(async { Err(RemoteError::new("unsupported on host")) })
    }
    fn on_media_read(&self, _req: MediaReadReq, stream: OutgoingStream, _cancel: CancelSignal) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let _ = stream.abort(RemoteError::new("unsupported on host")).await;
        })
    }
    fn on_media_close(&self, _req: MediaCloseReq, _cancel: CancelSignal) -> BoxFuture<'static, Result<OkRes, RemoteError>> {
        Box::pin(async { Err(RemoteError::new("unsupported on host")) })
    }
    fn on_art_get(&self, _req: ArtGetReq, _cancel: CancelSignal) -> BoxFuture<'static, Result<ArtGetRes, RemoteError>> {
        Box::pin(async { Err(RemoteError::new("unsupported on host")) })
    }
    fn on_control_call(&self, _req: ControlReq, _cancel: CancelSignal) -> BoxFuture<'static, Result<ControlRes, RemoteError>> {
        Box::pin(async { Err(RemoteError::new("unsupported on host")) })
    }
    fn on_control_stream(&self, _req: ControlReq, stream: OutgoingStream, _cancel: CancelSignal) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let _ = stream.abort(RemoteError::new("unsupported on host")).await;
        })
    }
    fn on_worker_event(&self, req: EventMsg) -> BoxFuture<'static, ()> {
        let shared = Arc::clone(&self.shared);
        Box::pin(async move {
            shared.dispatch_worker_event(&req.name, &req.payload_json);
        })
    }
    fn on_host_event(&self, _req: EventMsg) -> BoxFuture<'static, ()> {
        Box::pin(async {})
    }
}

// The JS engine: Holepunch's bare-kit-rust + bare-stow-host crates (raw HRPC binary stream).

#[cfg(not(feature = "engine-rust"))]
struct Transport {
    worklet: Arc<bare_kit::Worklet>,
    ipc: Arc<bare_stow_host::Ipc>,
}

#[cfg(not(feature = "engine-rust"))]
impl Drop for Transport {
    fn drop(&mut self) {
        let _ = self.ipc.terminate();
    }
}

#[cfg(not(feature = "engine-rust"))]
impl Transport {
    fn start(
        shared: &Arc<Shared>,
        in_tx: tokio_mpsc::UnboundedSender<Bytes>,
        mut out_rx: tokio_mpsc::UnboundedReceiver<Bytes>,
    ) -> Result<Transport, String> {
        unsafe {
            // A write to a closed socket or pipe must fail with EPIPE, not kill the app.
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        }
        let worklet = Arc::new(
            bare_kit::Worklet::builder()
                .source(BUNDLE)
                .start("/worker.bundle")
                .map_err(|err| format!("bare-kit start failed: {err}"))?,
        );
        let ipc = Arc::new(
            bare_stow_host::Ipc::builder()
                .timeout(Duration::from_secs(30))
                .wrap::<bare_kit::Worklet, _>(Arc::clone(&worklet), {
                    let worklet = Arc::clone(&worklet);
                    move || worklet.terminate()
                }),
        );
        std::thread::Builder::new()
            .name("peartube-worklet-exit".into())
            .spawn({
                let worklet = Arc::clone(&worklet);
                let ipc = Arc::clone(&ipc);
                move || ipc.exited(Some(worklet.wait()), None)
            })
            .map_err(|err| format!("bare-kit exit watcher failed: {err}"))?;
        ipc.ready().map_err(|err| format!("bare-kit worker not ready: {err}"))?;

        std::thread::Builder::new()
            .name("peartube-worklet-write".into())
            .spawn({
                let ipc = Arc::clone(&ipc);
                move || {
                    while let Some(chunk) = out_rx.blocking_recv() {
                        if (&*ipc).write_all(&chunk).is_err() {
                            break;
                        }
                    }
                }
            })
            .map_err(|err| format!("bare-kit writer thread failed: {err}"))?;

        std::thread::Builder::new()
            .name("peartube-worklet-read".into())
            .spawn({
                let ipc = Arc::clone(&ipc);
                let shared = Arc::clone(shared);
                move || {
                    let mut buf = vec![0u8; 64 * 1024];
                    loop {
                        match (&*ipc).read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                if in_tx.send(Bytes::copy_from_slice(&buf[..n])).is_err() {
                                    break;
                                }
                            }
                            Err(err) => {
                                let detail = format_bare_worker_error(&err);
                                eprintln!("PearTube P2P worker exited with error: {detail}");
                                log_worker_error(&detail);
                                shared.broadcast(Event::Fatal(err.to_string()));
                                break;
                            }
                        }
                    }
                    drop(in_tx);
                    shared.broadcast(Event::Exited);
                }
            })
            .map_err(|err| format!("bare-kit reader thread failed: {err}"))?;

        Ok(Transport { worklet, ipc })
    }

    fn suspend(&self, linger_ms: u64) {
        self.worklet.suspend(Some(Duration::from_millis(linger_ms)));
    }

    fn resume(&self) {
        self.worklet.resume();
    }
}

#[cfg(not(feature = "engine-rust"))]
fn format_bare_worker_error(err: &std::io::Error) -> String {
    if let Some(we) = err.get_ref().and_then(|e| e.downcast_ref::<bare_stow_host::WorkerError>()) {
        let mut out = format!("[{}] {}", we.code, we.message);
        if let Some(code) = we.exit_code {
            out.push_str(&format!(" (exit={code})"));
        }
        if let Some(sig) = we.signal {
            out.push_str(&format!(" (signal={sig})"));
        }
        if let Some(stack) = we.stack.as_deref().filter(|s| !s.is_empty()) {
            out.push('\n');
            out.push_str(stack);
        }
        out
    } else {
        err.to_string()
    }
}

#[cfg(not(feature = "engine-rust"))]
fn log_worker_error(detail: &str) {
    let dir = DATA_DIR.as_path();
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("worker-error.log");
    let truncate = std::fs::metadata(&path).map(|m| m.len() > 64 * 1024).unwrap_or(false);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(!truncate)
        .truncate(truncate)
        .open(&path)
    {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{ts}] {detail}");
    }
}

// The Rust engine: peartube_native.h, ABI 2 (raw binary byte stream).

#[cfg(feature = "engine-rust-static")]
extern crate peartube_native_ffi;

#[cfg(feature = "engine-rust")]
const ABI_VERSION: u32 = 2;
#[cfg(feature = "engine-rust")]
const PT_OK: i32 = 0;

#[cfg(feature = "engine-rust")]
type BytesCallback = extern "C" fn(*mut c_void, *const u8, usize);

#[cfg(feature = "engine-rust")]
unsafe extern "C" {
    fn pt_abi_version() -> u32;
    fn pt_init_bytes(
        config: *const u8,
        config_len: usize,
        on_bytes: BytesCallback,
        user_data: *mut c_void,
        out_handle: *mut *mut c_void,
    ) -> i32;
    fn pt_send_bytes(handle: *mut c_void, ptr: *const u8, len: usize) -> i32;
    fn pt_suspend(handle: *mut c_void, linger_ms: u64);
    fn pt_resume(handle: *mut c_void);
    fn pt_shutdown(handle: *mut c_void);
}

#[cfg(feature = "engine-rust")]
struct RustEngineSink {
    in_tx: tokio_mpsc::UnboundedSender<Bytes>,
}

/// The bytes callback runs on the engine's output thread, with bytes borrowed
/// only for the call: copy them into an owned `Bytes` and push into `bare-rpc`.
#[cfg(feature = "engine-rust")]
extern "C" fn engine_bytes(user_data: *mut c_void, ptr: *const u8, len: usize) {
    if user_data.is_null() || (ptr.is_null() && len > 0) || len == 0 {
        return;
    }
    let sink = unsafe { &*(user_data as *const RustEngineSink) };
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    let _ = sink.in_tx.send(Bytes::copy_from_slice(bytes));
}

#[cfg(feature = "engine-rust")]
struct Transport {
    handle: *mut c_void,
    _sink: Box<RustEngineSink>,
}

#[cfg(feature = "engine-rust")]
unsafe impl Send for Transport {}
#[cfg(feature = "engine-rust")]
unsafe impl Sync for Transport {}

#[cfg(feature = "engine-rust")]
impl Drop for Transport {
    fn drop(&mut self) {
        // Delivers every chunk already queued, then stops; no callback after it.
        unsafe { pt_shutdown(self.handle) }
    }
}

#[cfg(feature = "engine-rust")]
impl Transport {
    fn start(
        _shared: &Arc<Shared>,
        in_tx: tokio_mpsc::UnboundedSender<Bytes>,
        mut out_rx: tokio_mpsc::UnboundedReceiver<Bytes>,
    ) -> Result<Transport, String> {
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        }
        let version = unsafe { pt_abi_version() };
        if version != ABI_VERSION {
            return Err(format!(
                "The pinned Rust engine speaks ABI {version}, but this app needs ABI {ABI_VERSION}: re-pin native.lock"
            ));
        }
        let sink = Box::new(RustEngineSink { in_tx });
        let config = b"{}";
        let mut handle = std::ptr::null_mut();
        let user_data = (&*sink as *const RustEngineSink) as *mut c_void;
        let status = unsafe {
            pt_init_bytes(
                config.as_ptr(),
                config.len(),
                engine_bytes,
                user_data,
                &mut handle,
            )
        };
        if status != PT_OK {
            return Err(format!("The Rust engine could not start ({status})"));
        }
        let raw_handle = handle as usize;
        std::thread::Builder::new()
            .name("peartube-native-write".into())
            .spawn(move || {
                while let Some(chunk) = out_rx.blocking_recv() {
                    let st = unsafe { pt_send_bytes(raw_handle as *mut c_void, chunk.as_ptr(), chunk.len()) };
                    if st != PT_OK {
                        break;
                    }
                }
            })
            .map_err(|err| format!("peartube-native writer thread failed: {err}"))?;
        eprintln!("PearTube: peartube-native engine ABI {version} (HRPC binary)");
        Ok(Transport { handle, _sink: sink })
    }

    fn suspend(&self, linger_ms: u64) {
        unsafe { pt_suspend(self.handle, linger_ms) }
    }

    fn resume(&self) {
        unsafe { pt_resume(self.handle) }
    }
}

pub struct Worker {
    transport: Transport,
    rt: tokio::runtime::Runtime,
    hrpc: HrpcClient,
    shared: Arc<Shared>,
}

static WORKER_STARTED: AtomicBool = AtomicBool::new(false);
static WORKER: LazyLock<Result<Worker, String>> = LazyLock::new(|| {
    let res = Worker::spawn();
    if res.is_ok() {
        WORKER_STARTED.store(true, Ordering::SeqCst);
    }
    res
});

pub fn worker() -> Result<&'static Worker, String> {
    WORKER.as_ref().map_err(Clone::clone)
}

/// Immediately sends `vaultLock` to the running worker (without spawning a new worker if none was started).
pub fn lock_vault_if_running() {
    if !WORKER_STARTED.load(Ordering::SeqCst) {
        return;
    }
    if let Ok(w) = worker() {
        w.lock_vault_now();
    }
}

/// Drains empty xzone magazines across Rust, RocksDB, the engine, and VideoToolbox back to macOS as clean pages.
pub fn release_unused_memory() {
    unsafe {
        malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
    }
}

#[derive(Clone, Debug, Default)]
pub struct CastPlayTarget {
    pub key: String,
    pub title: String,
    pub start_pos_ms: u64,
    pub stream_url: Option<String>,
    pub id: Option<String>,
    pub size: u64,
}

impl Worker {
    fn spawn() -> Result<Worker, String> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("peartube-ipc-rt")
            .enable_all()
            .build()
            .map_err(|err| format!("IPC Tokio runtime failed: {err}"))?;
        let shared = Arc::new(Shared::default());
        let (in_tx, in_rx) = tokio_mpsc::unbounded_channel::<Bytes>();
        let (out_tx, out_rx) = tokio_mpsc::unbounded_channel::<Bytes>();
        let transport = Transport::start(&shared, in_tx, out_rx)?;
        let handler = Arc::new(WorkerEventHandler {
            shared: Arc::clone(&shared),
        });
        let hrpc = rt.block_on(async {
            let router = Arc::new(into_router(handler));
            let rpc = Rpc::from_channels(out_tx, in_rx, router, RpcOptions::default());
            HrpcClient::new(rpc)
        });
        let worker = Worker {
            transport,
            rt,
            hrpc,
            shared,
        };
        // First HRPC call, ahead of any other call: locks the engine into binary HRPC mode
        // and registers where casting keeps its identity.
        worker.control_call_blocking(
            "init",
            json!({ "castStorage": FOLDERS.cast.to_string_lossy() }),
        )?;
        Ok(worker)
    }

    /// Hands pending work to the node's peers and idles it, as the machine goes to sleep.
    pub fn suspend(&self, linger_ms: u64) {
        self.transport.suspend(linger_ms);
    }

    /// Comes back from `suspend`.
    pub fn resume(&self) {
        self.transport.resume();
    }

    /// Starts with the settings that are saved. If they name a channel but the account is gone, the engine does not
    /// start (`is_account_missing`): it would write a new account, which cannot write to that channel.
    pub async fn start(&self, settings: &Settings) -> Result<Status, String> {
        if !settings.tracker.is_empty() && settings.mnemonic.is_empty() && engine_account() == AccountStorage::Absent {
            return Err(format!(
                "{ACCOUNT_MISSING}: there is no account in {}. Settings name the channel {}. Link this Mac again with \
                 your recovery phrase or from another device, or remove the channel key in Settings to begin with a new \
                 account.",
                node_storage_dir().display(),
                settings.tracker
            ));
        }
        self.start_with_options(settings, None, None, false).await
    }

    pub async fn start_founding(&self, settings: &Settings) -> Result<Status, String> {
        let mut settings_json = serde_json::to_value(settings).map_err(|e| e.to_string())?;
        if let Some(obj) = settings_json.as_object_mut() {
            obj.insert("found".to_string(), json!(true));
        }
        let params = json!({
            "storageDir": node_storage_dir().to_string_lossy(),
            "settings": settings_json,
            "useReceiverKey": false,
        });
        self.start_engine(params).await
    }

    /// A start in the account folder. If the engine cannot open that (its error then names the folder) and there is
    /// another account, the error says where both are. If nobody can tell whether there is an account, the engine
    /// does not start: it takes a link to a missing identity.json or vault.enc for no account, and writes a new one.
    async fn start_engine(&self, params: Value) -> Result<Status, String> {
        if engine_account() == AccountStorage::Unreadable {
            let note = other_account_note().map_or_else(
                || format!("PearTube can't open the account in {}. PearTube did not start.", node_storage_dir().display()),
                str::to_string,
            );
            return Err(note);
        }
        self.call_as("start", params).await.map_err(|err| {
            let about_folder = err.contains(&*node_storage_dir().to_string_lossy());
            let Some(note) = other_account_note().filter(|_| about_folder) else { return err };
            eprintln!("PearTube: the engine did not start: {err}");
            note.to_string()
        })
    }

    pub async fn start_with_seed(&self, settings: &Settings, master_seed: Option<&str>) -> Result<Status, String> {
        self.start_with_options(settings, master_seed, None, false).await
    }

    /// Starts the engine in the account folder without an account, for a pairing: it writes no identity before that.
    pub async fn start_guest(&self, settings: &Settings) -> Result<Status, String> {
        self.start_engine(json!({
            "storageDir": node_storage_dir().to_string_lossy(),
            "settings": settings,
            "useReceiverKey": true,
            "guest": true,
        }))
        .await
    }

    pub async fn start_with_options(
        &self,
        settings: &Settings,
        master_seed: Option<&str>,
        vault_key: Option<&str>,
        use_receiver_key: bool,
    ) -> Result<Status, String> {
        let mut params = json!({
            "storageDir": node_storage_dir().to_string_lossy(),
            "settings": settings,
            "useReceiverKey": use_receiver_key,
        });
        if let Some(seed) = master_seed.filter(|s| !s.is_empty()) {
            params["masterSeed"] = Value::String(seed.to_string());
        }
        if let Some(vk) = vault_key.filter(|s| !s.is_empty()) {
            params["vaultKey"] = Value::String(vk.to_string());
        }
        let status = self.start_engine(params).await?;
        eprintln!("PearTube: node started, channel {} tracker {}", status.channel, status.tracker);
        Ok(status)
    }

    pub async fn normalize_settings(&self, raw: Value, require_channel: bool) -> Result<Settings, String> {
        self.call_as("normalizeSettings", json!({ "settings": raw, "requireChannel": require_channel }))
            .await
    }

    /// Applies the playback cache ceiling without restarting the engine.
    pub async fn set_cache_max(&self, max_bytes: u64) -> Result<u64, String> {
        let value = self.call("setCacheMax", json!({ "maxBytes": max_bytes })).await?;
        Ok(value.get("cacheMaxBytes").and_then(Value::as_u64).unwrap_or(0))
    }

    pub async fn status(&self) -> Result<Status, String> {
        self.call_as("status", json!({})).await
    }

    /// Every entry for `id`, or the whole subscribed catalog when `id` is None.
    pub async fn search(&self, id: Option<&str>) -> Result<Vec<Entry>, String> {
        self.call_as("search", json!({ "id": id })).await
    }

    pub async fn add_source(&self, key: &str, alias: &str) -> Result<Value, String> {
        self.call("addSource", json!({ "key": key, "kind": "channel", "alias": alias })).await
    }

    pub async fn remove_source(&self, key: &str) -> Result<(), String> {
        self.call("removeSource", json!({ "key": key })).await.map(drop)
    }

    pub async fn focus_source(&self, key: &str) -> Result<(), String> {
        self.call("focusSource", json!({ "key": key })).await.map(drop)
    }

    pub async fn open_uri(&self, uri: &str) -> Result<OpenUriResult, String> {
        self.call_as("openUri", json!({ "uri": uri })).await
    }

    /// Relays this app does not follow, searched by words in any order. The same query again within 10 s returns
    /// the answers that arrived since; after that it asks the relays again.
    pub async fn search_global(&self, query: &str) -> Result<Vec<GlobalHit>, String> {
        self.call_as("searchGlobal", json!({ "query": query })).await
    }


    pub async fn warm(&self, key: &str) -> Result<(), String> {
        self.call("warm", json!({ "key": key })).await.map(drop)
    }

    /// A film is playing here: stop fetching blocks ahead for peers so the picture never waits
    /// behind the seeding read-ahead. Peers still get every block on demand.
    pub async fn set_player_active(&self, active: bool) -> Result<(), String> {
        self.call("setPlayerActive", json!({ "active": active })).await.map(drop)
    }
    pub async fn remove_entry(&self, key: &str) -> Result<(), String> {
        self.call("remove", json!({ "key": key })).await.map(drop)
    }
    pub async fn identity(&self, reveal_mnemonic: bool) -> Result<IdentityInfo, String> {
        self.call_as("identity", json!({ "revealMnemonic": reveal_mnemonic })).await
    }
    pub async fn vault_status(&self) -> Result<VaultStatus, String> {
        self.call_as("vaultStatus", json!({})).await
    }
    pub async fn vault_setup(&self, params: Value) -> Result<VaultSetupResult, String> {
        self.call_as("vaultSetup", params).await
    }
    pub async fn vault_unlock(&self, params: Value) -> Result<VaultUnlockResult, String> {
        self.call_as("vaultUnlock", params).await
    }
    pub async fn vault_lock(&self) -> Result<VaultStatus, String> {
        self.call_as("vaultLock", json!({})).await
    }
    pub async fn vault_seal_pending(&self, record: Value) -> Result<VaultSealResult, String> {
        self.call_as("vaultSealPending", json!({ "record": record })).await
    }
    pub async fn account_sync_status(&self) -> Result<AccountSyncStatus, String> {
        self.call_as("accountSyncStatus", json!({})).await
    }
    pub async fn account_state(&self) -> Result<AccountState, String> {
        self.call_as("accountState", json!({})).await
    }
    pub async fn account_merge_plan(&self, local_snapshot: Value) -> Result<AccountMergePlan, String> {
        self.call_as("accountMergePlan", json!({ "localSnapshot": local_snapshot })).await
    }
    pub async fn account_put(&self, key: &str, value: Value) -> Result<Value, String> {
        self.call("accountPut", json!({ "key": key, "value": value })).await
    }
    pub async fn account_delete(&self, key: &str) -> Result<Value, String> {
        self.call("accountDelete", json!({ "key": key })).await
    }
    pub async fn pair_start(&self, params: Value) -> Result<PairStatus, String> {
        self.call_as("pairStart", params).await
    }
    pub async fn pair_cancel(&self) -> Result<PairStatus, String> {
        self.call_as("pairCancel", json!({})).await
    }
    pub async fn pair_status(&self) -> Result<PairStatus, String> {
        self.call_as("pairStatus", json!({})).await
    }
    pub async fn pair_approve(&self, request_id: &str) -> Result<Value, String> {
        self.call("pairApprove", json!({ "requestId": request_id })).await
    }
    pub async fn pair_deny(&self, request_id: &str) -> Result<Value, String> {
        self.call("pairDeny", json!({ "requestId": request_id })).await
    }
    pub async fn pair_join(&self, params: Value) -> Result<PairJoinResult, String> {
        self.call_as("pairJoin", params).await
    }
    pub async fn generate_recovery_phrase(&self, word_count: u8) -> Result<RecoveryPhraseDraft, String> {
        self.call_as("generateRecoveryPhrase", json!({ "wordCount": word_count })).await
    }
    pub async fn claim_device(&self, master_seed: &str, mnemonic: &str, alias: &str) -> Result<Value, String> {
        let params = if !master_seed.is_empty() {
            json!({ "masterSeed": master_seed, "alias": alias })
        } else {
            json!({ "mnemonic": mnemonic, "alias": alias })
        };
        self.call("claimDevice", params).await
    }
    pub async fn migrate_local_library(&self) -> Result<Value, String> {
        self.call("migrateLocalLibrary", json!({})).await
    }
    /// Fire-and-forget synchronous `vaultLock` dispatch for app shutdown paths.
    pub fn lock_vault_now(&self) {
        let hrpc = self.hrpc.clone();
        self.rt.spawn(async move {
            let _ = hrpc
                .control_call(&ControlReq {
                    method: "vaultLock".into(),
                    params_json: "{}".into(),
                })
                .await;
        });
    }
    pub async fn revoke_writer(&self, writer: &str, purge_entries: bool) -> Result<(), String> {
        self.call("revokeWriter", json!({ "writer": writer, "purgeEntries": purge_entries })).await.map(drop)
    }
    pub async fn rename_writer(&self, writer: &str, name: &str) -> Result<(), String> {
        self.call("renameWriter", json!({ "writer": writer, "name": name })).await.map(drop)
    }
    pub async fn rotate_epoch(&self) -> Result<Value, String> {
        self.call("rotateEpoch", json!({})).await
    }
    pub async fn clear_cache(&self, key: Option<&str>) -> Result<(), String> {
        self.call("clearCache", json!({ "key": key })).await.map(drop)
    }
    pub async fn cast_status(&self) -> Result<CastStatus, String> {
        self.call_as("castStatus", json!({})).await
    }

    pub async fn cast_pair(&self, params: Value) -> Result<CastStatus, String> {
        self.call_as("castPair", params).await
    }

    pub async fn cast_remove(&self, id: &str) -> Result<CastStatus, String> {
        self.call_as("castRemove", json!({ "id": id })).await
    }

    pub async fn cast_play(&self, receiver_id: &str, key: &str, prefer_mode: &str, start_position_ms: u64) -> Result<CastStatus, String> {
        self.cast_play_target(
            receiver_id,
            &CastPlayTarget {
                key: key.to_string(),
                start_pos_ms: start_position_ms,
                ..CastPlayTarget::default()
            },
            prefer_mode,
        )
        .await
    }

    pub async fn cast_play_target(
        &self,
        receiver_id: &str,
        target: &CastPlayTarget,
        prefer_mode: &str,
    ) -> Result<CastStatus, String> {
        let mut params = json!({
            "receiverId": receiver_id,
            "key": target.key,
            "preferMode": prefer_mode,
            "startPositionMs": target.start_pos_ms,
        });
        if let Some(url) = target.stream_url.as_deref().map(str::trim).filter(|u| !u.is_empty())
            && let Some(obj) = params.as_object_mut()
        {
            obj.insert("streamUrl".into(), json!(url));
            if !target.title.trim().is_empty() {
                obj.insert("title".into(), json!(target.title));
            }
            if let Some(id) = target.id.as_deref().map(str::trim).filter(|i| !i.is_empty()) {
                obj.insert("id".into(), json!(id));
            }
            if target.size > 0 {
                obj.insert("size".into(), json!(target.size));
            }
        }
        self.call_as("castPlay", params).await
    }

    pub async fn cast_control(&self, params: Value) -> Result<CastStatus, String> {
        self.call_as("castControl", params).await
    }

    pub async fn cast_stop(&self, stop_playback: bool) -> Result<CastStatus, String> {
        self.call_as("castStop", json!({ "stopPlayback": stop_playback })).await
    }

    pub async fn receiver_start(&self, name: &str, open_auth: bool) -> Result<ReceiverInfo, String> {
        self.receiver_start_with_options(name, open_auth, None, None, None).await
    }

    /// Starts a receiver without an account. It runs from a folder of its own: `cast/` can hold an identity from the
    /// time before the TV was linked, and the engine would take that one. The receiver's key stays in `cast/`.
    pub async fn receiver_start_guest(
        &self,
        name: &str,
        open_auth: bool,
        settings: &Settings,
    ) -> Result<ReceiverInfo, String> {
        // Nothing in it is worth keeping, so it stays in Caches.
        let mut params = receiver_start_params(name, open_auth, &STORE_DIR.join("guest"));
        params["settings"] = serde_json::to_value(settings).map_err(|e| e.to_string())?;
        params["guest"] = json!(true);
        self.call_as("receiverStart", params).await
    }

    pub async fn receiver_start_with_options(
        &self,
        name: &str,
        open_auth: bool,
        settings: Option<&Settings>,
        vault_key: Option<&str>,
        master_seed: Option<&str>,
    ) -> Result<ReceiverInfo, String> {
        let mut params = receiver_start_params(name, open_auth, &FOLDERS.cast);
        if let Some(s) = settings {
            params["settings"] = serde_json::to_value(s).map_err(|e| e.to_string())?;
        }
        if let Some(vk) = vault_key.filter(|s| !s.is_empty()) {
            params["vaultKey"] = Value::String(vk.to_string());
        }
        if let Some(seed) = master_seed.filter(|s| !s.is_empty()) {
            params["masterSeed"] = Value::String(seed.to_string());
        }
        self.call_as("receiverStart", params).await
    }

    pub async fn receiver_report_state(&self, state: Value) -> Result<(), String> {
        self.call("receiverReportState", json!({ "state": state })).await.map(drop)
    }
    pub fn subscribe(&self) -> mpsc::UnboundedReceiver<Event> {
        let (tx, rx) = mpsc::unbounded();
        self.shared.subscribers.lock().push(tx);
        rx
    }

    /// Executes an HRPC `controlCall` asynchronously (safe to await on GPUI's executor).
    pub async fn call(&self, method: &str, params: Value) -> Reply {
        self.call_as(method, params).await
    }

    /// Executes an HRPC `controlCall` and decodes the reply JSON straight into `T` on the IPC
    /// runtime: no intermediate `Value`, and no decode work on GPUI's foreground thread.
    async fn call_as<T: DeserializeOwned + Send + 'static>(&self, method: &str, params: Value) -> Result<T, String> {
        let (tx, rx) = oneshot::channel();
        let hrpc = self.hrpc.clone();
        let req = ControlReq {
            method: method.to_owned(),
            params_json: params.to_string(),
        };
        self.rt.spawn(async move {
            let res = hrpc
                .control_call(&req)
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| decode_reply(&r.result_json));
            let _ = tx.send(res);
        });
        rx.await.map_err(|_| "The P2P worker stopped".to_string())?
    }

    /// Blocking HRPC `controlCall` for background worker threads (`ApiClient`, downloads, etc.).
    pub fn control_call_blocking(&self, method: &str, params: Value) -> Result<Value, String> {
        let hrpc = self.hrpc.clone();
        let req = ControlReq {
            method: method.to_owned(),
            params_json: params.to_string(),
        };
        self.rt.block_on(async move {
            let res = hrpc.control_call(&req).await.map_err(|e| e.to_string())?;
            serde_json::from_str::<Value>(&res.result_json)
                .map_err(|e| format!("Invalid worker JSON reply: {e}"))
        })
    }

    /// Blocking HRPC `controlStream` (e.g. `search.sources`), invoking `on_frame` per JSON frame.
    pub fn control_stream_blocking<F>(&self, method: &str, params: Value, mut on_frame: F) -> Result<(), String>
    where
        F: FnMut(Value),
    {
        let hrpc = self.hrpc.clone();
        let req = ControlReq {
            method: method.to_owned(),
            params_json: params.to_string(),
        };
        self.rt.block_on(async move {
            let mut stream = hrpc.control_stream(&req).await.map_err(|e| e.to_string())?;
            while let Some(chunk) = stream.next().await {
                let bytes = chunk.map_err(|e| e.to_string())?;
                if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                    on_frame(val);
                }
            }
            Ok(())
        })
    }

    /// Blocking HRPC `artGet` for raw binary P2P artwork and thumbnails.
    pub fn art_get_blocking(&self, kind: &str, id: &str, provider: &str) -> Result<ArtGetRes, String> {
        let hrpc = self.hrpc.clone();
        let req = ArtGetReq {
            kind: kind.to_owned(),
            id: id.to_owned(),
            provider: provider.to_owned(),
        };
        self.rt
            .block_on(async move { hrpc.art_get(&req).await.map_err(|e| e.to_string()) })
    }

    /// Blocking HRPC `mediaOpen` returning a session handle and sniffed metadata.
    pub fn media_open_blocking(&self, req: MediaOpenReq) -> Result<MediaOpenRes, String> {
        let hrpc = self.hrpc.clone();
        self.rt
            .block_on(async move { hrpc.media_open(&req).await.map_err(|e| e.to_string()) })
    }

    /// Blocking HRPC `mediaRead` streaming 60 KiB binary chunks into `on_chunk`.
    /// Dropping or cancelling flips `cancel_notify` and sends `bare-rpc` `CANCEL = 4` immediately.
    pub fn media_read_stream_blocking<F>(
        &self,
        req: MediaReadReq,
        cancel_flag: &Arc<AtomicBool>,
        cancel_notify: &Arc<tokio::sync::Notify>,
        mut on_chunk: F,
    ) -> Result<(), String>
    where
        F: FnMut(&[u8]) -> Result<bool, String>,
    {
        let hrpc = self.hrpc.clone();
        let flag = Arc::clone(cancel_flag);
        let notify = Arc::clone(cancel_notify);
        self.rt.block_on(async move {
            if flag.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            let mut stream = tokio::select! {
                biased;
                () = wait_cancelled(&flag, &notify) => return Err("cancelled".into()),
                res = hrpc.media_read(&req) => res.map_err(|e| e.to_string())?,
            };
            loop {
                let next = tokio::select! {
                    biased;
                    () = wait_cancelled(&flag, &notify) => {
                        stream.cancel(RemoteError::cancelled("reader cancelled"));
                        return Err("cancelled".into());
                    }
                    item = stream.next() => item,
                };
                match next {
                    Some(Ok(chunk)) => {
                        if !on_chunk(&chunk)? {
                            stream.cancel(RemoteError::cancelled("reader stopped"));
                            return Ok(());
                        }
                    }
                    Some(Err(err)) => return Err(err.to_string()),
                    None => return Ok(()),
                }
            }
        })
    }

    /// Fires a non-blocking `mediaClose` so the worker frees the Hypercore session.
    pub fn media_close_async(&self, handle: u64) {
        let hrpc = self.hrpc.clone();
        self.rt.spawn(async move {
            let _ = hrpc.media_close(&MediaCloseReq { handle }).await;
        });
    }
}

async fn wait_cancelled(flag: &AtomicBool, notify: &tokio::sync::Notify) {
    loop {
        let notified = notify.notified();
        if flag.load(Ordering::Acquire) {
            return;
        }
        notified.await;
    }
}

impl Shared {
    fn dispatch_worker_event(&self, name: &str, payload_json: &str) {
        let msg = serde_json::from_str::<Value>(payload_json).unwrap_or_else(|_| json!({}));
        match name {
            "update" => self.broadcast(Event::Update),
            "sources" => {
                if let Ok(list) = serde_json::from_value::<Vec<SourceSpec>>(
                    msg.get("sources").cloned().unwrap_or(Value::Null),
                ) {
                    self.broadcast(Event::Sources(list));
                }
                self.broadcast(Event::Update);
            }
            "cast" => {
                if let Ok(st) = serde_json::from_value::<CastStatus>(
                    msg.get("cast").cloned().unwrap_or(Value::Null),
                ) {
                    self.broadcast(Event::Cast(st));
                }
            }
            "vault" => {
                if let Ok(st) = serde_json::from_value::<VaultStatus>(
                    msg.get("vault").cloned().unwrap_or(Value::Null),
                ) {
                    self.broadcast(Event::Vault(st));
                }
            }
            "account" => self.broadcast(Event::Account),
            "pair" => {
                if let Ok(st) = serde_json::from_value::<PairStatus>(
                    msg.get("pair").cloned().unwrap_or(Value::Null),
                ) {
                    self.broadcast(Event::Pair(st));
                }
            }
            "receiverCommand" => {
                if let Ok(cmd) = serde_json::from_value::<ReceiverCommand>(
                    msg.get("command").cloned().unwrap_or(Value::Null),
                ) {
                    self.broadcast(Event::ReceiverCommand(cmd));
                }
            }
            "fatal" => {
                self.broadcast(Event::Fatal(
                    msg.get("error").and_then(Value::as_str).unwrap_or("").to_string(),
                ));
            }
            _ => {}
        }
    }

    fn broadcast(&self, event: Event) {
        self.subscribers.lock().retain(|tx| tx.unbounded_send(event.clone()).is_ok());
    }
}

/// Decodes a worker reply: malformed JSON and a reply of the wrong shape keep distinct messages.
fn decode_reply<T: DeserializeOwned>(json: &str) -> Result<T, String> {
    serde_json::from_str(json).map_err(|err| match err.classify() {
        serde_json::error::Category::Data => format!("Unexpected reply from the P2P worker: {err}"),
        _ => format!("Invalid worker JSON reply: {err}"),
    })
}

/// A transfer rate is a JSON number and may be fractional; the UI shows whole bytes.
fn whole_bytes<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    Ok(f64::deserialize(deserializer)?.max(0.0).round() as u64)
}

static APP_DIR_NAME: OnceLock<&'static str> = OnceLock::new();

/// Sets the per-app directory segment under `Library/Application Support/` and `Library/Caches/`.
/// Must be called before `DATA_DIR`, `STORE_DIR`, or `worker()` is accessed. Defaults to `"PearTube"`.
pub fn set_app_dir_name(name: &'static str) {
    let _ = APP_DIR_NAME.set(name);
}

fn app_dir_name() -> &'static str {
    APP_DIR_NAME.get().copied().unwrap_or("PearTube")
}

/// The same folders for the whole run, whatever the engine writes into them.
static FOLDERS: LazyLock<engine_folders::Folders> =
    LazyLock::new(|| engine_folders::choose(&STORE_DIR, &DATA_DIR));

/// The engine folder: `<DATA_DIR>/node`, or the one in Caches when it did not move (engine_folders.rs).
pub fn node_storage_dir() -> PathBuf {
    FOLDERS.node.clone()
}

/// Whether the engine has an account to start with (engine_folders.rs).
pub fn engine_account() -> AccountStorage {
    engine_folders::account(&FOLDERS.node)
}

/// What the user reads when the engine cannot open the account, if there is another one in Caches. Nothing chooses it.
pub fn other_account_note() -> Option<&'static str> {
    static NOTE: LazyLock<Option<String>> = LazyLock::new(|| FOLDERS.other_account_note());
    NOTE.as_deref()
}

const ACCOUNT_MISSING: &str = "PearTube did not start and made no new account";

/// Whether `Worker::start` stopped because the account is gone.
pub fn is_account_missing(err: &str) -> bool {
    err.starts_with(ACCOUNT_MISSING)
}

/// Moves the engine's folders out of Caches. An app calls this once, right after its single-instance lock. If it
/// returns `false`, the engine must not start: the user has been told why, and this app must end.
pub fn prepare_engine_folders() -> bool {
    let rename = |old: &Path, new: &Path| std::fs::rename(old, new);
    if let Some(log) = engine_folders::prepare(&STORE_DIR, &DATA_DIR, rename, engine_folders::exclude_from_backup) {
        log.iter().for_each(|line| eprintln!("{line}"));
        return take_old_receiver();
    }
    eprintln!("PearTube: another PearTube has the library in Caches open");
    alert("Another PearTube is open", "An older PearTube is using your library. Quit it, then open this one again.", "");
    false
}

/// The receiver app has folders of its own since v0.5.1 (`engine_folders::take_receiver`). If this returns `false`,
/// the engine must not start: it would make a new key and lock out every paired phone, or share a key.
fn take_old_receiver() -> bool {
    static LOCKS: OnceLock<Vec<std::fs::File>> = OnceLock::new();
    let (caches, support) = (STORE_DIR.with_file_name("PearTube"), DATA_DIR.with_file_name("PearTube"));
    if *STORE_DIR == *DATA_DIR || support == *DATA_DIR {
        return true;
    }
    let taken = engine_folders::take_receiver([&caches, &support], &FOLDERS.cast, engine_folders::exclude_from_backup);
    if let Err(why) = &taken {
        eprintln!("PearTube: did not take the pairing of the older receiver over: {why:?}");
    }
    match taken {
        Ok(taken) => {
            if taken.copied {
                eprintln!("PearTube: took the pairing of the older receiver over");
            }
            if let Some(why) = taken.passed_over {
                eprintln!("PearTube: another file of the older receiver was not used: {why:?}");
            }
            let _ = LOCKS.set(taken.locks);
            true
        }
        Err(NotTaken::InUse) => {
            let message = "An older PearTube Receiver, or PearTube, is using the pairing of this receiver. \
                           Quit it, then open this one again.";
            alert("Another PearTube is open", message, "");
            false
        }
        Err(NotTaken::Failed(why)) => {
            let message = format!(
                "{why}\n\nPearTube Receiver did not start, so your phones stay paired. Fix this, then open it again."
            );
            alert("PearTube Receiver can't take over its paired phones", &message, "");
            false
        }
        // Nobody can repair the key, so the user may go on without it.
        Err(NotTaken::Damaged(file)) => {
            let message = format!(
                "This file is damaged: {}\n\nQuit if you can put a good copy back. If you start a new pairing, \
                 you must pair every phone again.",
                file.display()
            );
            let buttons = "buttons {\"Start New Pairing\", \"Quit\"} default button \"Quit\" cancel button \"Quit\"";
            alert("PearTube Receiver can't read its paired phones", &message, buttons)
        }
    }
}

/// Shows a message and waits. Returns `false` if the user chose the cancel button in `buttons`, or nothing was shown.
fn alert(title: &str, message: &str, buttons: &str) -> bool {
    let show = format!("display alert (item 1 of argv) message (item 2 of argv) {buttons}");
    std::process::Command::new("/usr/bin/osascript")
        .args(["-e", "on run argv", "-e", &show, "-e", "end run", title, message])
        .status()
        .is_ok_and(|status| status.success())
}

/// Every receiver start names its folder. The worklet keeps the last one, so after a link in the same run the
/// receiver would go on in `guest/`.
fn receiver_start_params(name: &str, open_auth: bool, folder: &Path) -> Value {
    json!({ "name": name, "openAuth": open_auth, "peerStorage": folder.to_string_lossy() })
}

/// Whether an engine folder holds an account (`identity.json` or `vault.enc`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccountStorage {
    Present,
    Absent,
    /// Nobody can tell: a folder without read access, or a link to a disk that is not there. It may hold an account,
    /// so nothing may be written in its place.
    Unreadable,
}

pub(crate) const ACCOUNT_FILES: &[&str] = &["identity.json", "vault.enc"];

pub fn account_storage(dir: &Path) -> AccountStorage {
    storage_with(dir, ACCOUNT_FILES)
}

/// Whether an engine folder holds a saved vault.
pub fn vault_storage(dir: &Path) -> AccountStorage {
    storage_with(dir, &["vault.enc"])
}

/// Whether `dir` holds one of `files`.
pub(crate) fn storage_with(dir: &Path, files: &[&str]) -> AccountStorage {
    let mut found = AccountStorage::Absent;
    for file in files.iter().map(|file| dir.join(file)) {
        match std::fs::metadata(&file) {
            Ok(meta) if meta.is_file() => return AccountStorage::Present,
            // Missing, and not behind a link to a place that is not there now.
            Err(err)
                if err.kind() == std::io::ErrorKind::NotFound
                    && !file.is_symlink()
                    && (dir.exists() || !dir.is_symlink()) => {}
            _ => found = AccountStorage::Unreadable,
        }
    }
    found
}

/// Where the app keeps its settings, the engine's unpacked assets and the
/// engine's folders: the same place the Dioxus app used, so an upgrade keeps
/// them. PEARTUBE_STORAGE overrides this and STORE_DIR.
pub static DATA_DIR: LazyLock<PathBuf> = LazyLock::new(|| {
    app_dir(&format!("Library/Application Support/{}", app_dir_name()))
});

/// Only for what can be made again, such as the OTA updater's store (update.rs):
/// macOS may empty Library/Caches. The engine's folders lived here before they
/// moved to DATA_DIR.
pub static STORE_DIR: LazyLock<PathBuf> = LazyLock::new(|| {
    app_dir(&format!("Library/Caches/{}", app_dir_name()))
});

fn app_dir(in_home: &str) -> PathBuf {
    if let Some(dir) = std::env::var_os("PEARTUBE_STORAGE") {
        return dir.into();
    }
    PathBuf::from(std::env::var_os("HOME").expect("HOME is set")).join(in_home)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_list_names_no_role_and_marks_limited_records() {
        let device = |role: &str, alias: &str, self_device| {
            let w = WriterInfo { key: "ab12cd34".into(), role: role.into(), alias: alias.into(), self_device };
            (w.name(), w.note())
        };
        assert_eq!(device("owner", "primary", true), ("This device".into(), ""));
        assert_eq!(device("owner", "Test Mac", true), ("Test Mac".into(), "This device"));
        assert_eq!(device("owner", "primary", false), ("Device (ab12cd)".into(), ""));
        assert_eq!(device("mod", "Test phone", false), ("Test phone".into(), "Limited access"));
        assert_eq!(device("writer", "Test Mac", true), ("Test Mac".into(), "This device · Limited access"));
    }

    #[test]
    fn each_receiver_start_names_its_own_folder() {
        for folder in ["cast", "guest"] {
            let params = receiver_start_params("TV", true, &STORE_DIR.join(folder));
            assert_eq!(params["peerStorage"], json!(STORE_DIR.join(folder)), "{folder}");
        }
    }

    #[test]
    fn an_account_folder_that_cannot_be_read_is_not_an_empty_one() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let root = std::env::temp_dir().join(format!("peartube-account-storage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let folder = |name: &str, file: Option<&str>| {
            let dir = root.join(name);
            std::fs::create_dir_all(&dir).expect("create a folder");
            if let Some(file) = file {
                std::fs::write(dir.join(file), b"{}").expect("write a file");
            }
            dir
        };
        let mode = |dir: &Path, mode| {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).expect("set the mode");
        };
        let no_access = folder("no access", Some("identity.json"));
        mode(&no_access, 0o000);
        std::fs::write(root.join("a file"), b"").expect("write a file");
        symlink(root.join("no such disk/node"), root.join("a link to a missing disk")).expect("link");
        symlink(folder("moved", Some("vault.enc")), root.join("a link to a folder")).expect("link");
        let rows = [
            (folder("identity", Some("identity.json")), AccountStorage::Present),
            (folder("vault", Some("vault.enc")), AccountStorage::Present),
            (root.join("a link to a folder"), AccountStorage::Present),
            (folder("empty", None), AccountStorage::Absent),
            (folder("only a log", Some("diagnostics.log")), AccountStorage::Absent),
            (root.join("gone"), AccountStorage::Absent),
            (no_access.clone(), AccountStorage::Unreadable),
            (root.join("a file"), AccountStorage::Unreadable),
            (root.join("a link to a missing disk"), AccountStorage::Unreadable),
        ];
        let found = rows.each_ref().map(|(dir, _)| account_storage(dir));
        mode(&no_access, 0o700);
        std::fs::remove_dir_all(&root).expect("remove the temp dir");
        for ((dir, expected), found) in rows.iter().zip(found) {
            assert_eq!(found, *expected, "{}", dir.display());
        }
    }

    #[test]
    fn decode_reply_matches_value_decode_and_keeps_error_kinds() {
        let reply = json!([
            { "key": "k1", "id": "imdb:tt1", "title": "A", "size": 5, "sha256": "s", "local": true,
              "streamUrl": "http://x/1", "private": true, "season": null, "extra": { "ignored": [1, 2] } },
            { "key": "k2", "id": "mb:r:s01e02", "title": "B · C", "size": 7, "sha256": "t", "local": false,
              "cachedBytes": 3, "streamUrl": "http://x/2", "season": 1, "episode": 2, "seriesKey": "mb:r",
              "downloadUrl": "http://x/d", "music": { "title": "T", "artist": "B", "dzAlbum": "9" } }
        ])
        .to_string();
        let direct: Vec<Entry> = decode_reply(&reply).expect("search reply");
        let via_value: Vec<Entry> =
            serde_json::from_value(serde_json::from_str::<Value>(&reply).expect("reply JSON")).expect("reply entries");
        assert_eq!(direct, via_value);
        assert!(direct[0].is_private);
        assert_eq!(direct[1].music.as_ref().and_then(|m| m.dz_album.as_deref()), Some("9"));

        let malformed = decode_reply::<Vec<Entry>>("[{").unwrap_err();
        assert!(malformed.starts_with("Invalid worker JSON reply:"), "{malformed}");
        let wrong_shape = decode_reply::<Vec<Entry>>(r#"{"key":"k"}"#).unwrap_err();
        assert!(wrong_shape.starts_with("Unexpected reply from the P2P worker:"), "{wrong_shape}");
        let missing_field = decode_reply::<Vec<Entry>>(r#"[{"key":"k"}]"#).unwrap_err();
        assert!(missing_field.starts_with("Unexpected reply from the P2P worker:"), "{missing_field}");
    }

    #[test]
    fn open_uri_result_deserializes_access_and_channel_payloads() {
        let ch = "aa".repeat(32);
        let ep_key = "ef".repeat(32);
        let access_json = json!({
            "action": "access",
            "channel": ch,
            "epoch": 4,
            "key": ep_key,
            "source": {
                "key": ch,
                "kind": "channel",
                "alias": "Private",
                "primary": false,
                "writable": false
            }
        });
        let parsed: OpenUriResult = serde_json::from_value(access_json).expect("access OpenUriResult");
        assert_eq!(parsed.action, "access");
        assert_eq!(parsed.channel.as_deref(), Some(ch.as_str()));
        assert_eq!(parsed.epoch, Some(4));
        assert_eq!(parsed.key.as_deref(), Some(ep_key.as_str()));
        assert_eq!(parsed.source.as_ref().map(|s| s.key.as_str()), Some(ch.as_str()));

        let chan_json = json!({
            "action": "channel",
            "source": { "key": ch, "kind": "channel", "alias": "Public" }
        });
        let chan_parsed: OpenUriResult = serde_json::from_value(chan_json).expect("channel OpenUriResult");
        assert_eq!(chan_parsed.action, "channel");
        assert!(chan_parsed.channel.is_none());
        assert!(chan_parsed.epoch.is_none());
        assert!(chan_parsed.key.is_none());
    }

    #[test]
    fn account_merge_plan_deserializes_canonical_core_payload() {
        let add_ch = "33".repeat(32);
        let upd_ch = "44".repeat(32);
        let del_ch = "55".repeat(32);
        let pass_ch = "66".repeat(32);
        let pass_key = "77".repeat(32);
        let payload = json!({
            "sources": {
                "add": [{ "key": add_ch, "kind": "channel", "alias": "New Channel" }],
                "updateAlias": [{ "key": upd_ch, "alias": "Renamed Channel" }],
                "remove": [del_ch]
            },
            "watchHistory": {
                "put": [{
                    "entryKey": "chA/tt1",
                    "key": "chA/tt1",
                    "id": "imdb:tt1",
                    "positionMs": 45000,
                    "durationMs": 100000,
                    "updatedAt": 1700000200000_u64
                }],
                "remove": ["chA/ttDel"]
            },
            "musicState": {
                "apply": {
                    "trackKey": "t2",
                    "queueKeys": ["t1", "t2"],
                    "order": [1, 0],
                    "index": 0,
                    "positionMs": 9000,
                    "sourceLabel": "Late Night",
                    "shuffle": true,
                    "repeatMode": "all",
                    "pausedForVideo": false,
                    "finished": false,
                    "updatedAt": 1700000999000_u64
                },
                "deferred": false
            },
            "discoverCreators": {
                "follow": [{
                    "source": "youtube",
                    "id": "UC_NEW",
                    "name": "New",
                    "url": "https://youtube.com/@new",
                    "handle": "@new",
                    "addedAt": 1700000100000_u64
                }],
                "remove": [{
                    "key": "discover:youtube:UC_GONE",
                    "source": "youtube",
                    "id": "UC_GONE",
                    "url": "https://youtube.com/@gone"
                }]
            },
            "accessKeys": {
                "add": [{
                    "id": format!("{pass_ch}:2"),
                    "channel": pass_ch,
                    "epoch": 2,
                    "key": pass_key,
                    "passUri": format!("peartube://access/{pass_ch}:2:{pass_key}"),
                    "updatedAt": 1700000000000_u64
                }],
                "remove": [format!("{add_ch}:1")]
            },
            "soulseek": {
                "apply": {
                    "username": "alice",
                    "password": "local-secret-password",
                    "server": "",
                    "sharePublicMusic": true,
                    "updatedAt": 1700000500000_u64
                }
            },
            "visitedShelves": {
                "list": [
                    { "peer": "peer-top", "label": "peer-top", "visitedAt": 200000, "trackCount": 44, "folderCount": 2 },
                    { "peer": "peer-00", "label": "Peer 0", "visitedAt": 99999 }
                ],
                "changed": true
            },
            "networkPrefs": {
                "apply": {
                    "privateRouting": true,
                    "relayThrough": [add_ch],
                    "bootstrap": ["dht.example.org:49737"],
                    "updatedAt": 1700000600000_u64
                },
                "restartNeeded": true
            }
        });

        let plan: AccountMergePlan = serde_json::from_value(payload).expect("AccountMergePlan");
        assert_eq!(plan.sources.add.len(), 1);
        assert_eq!(plan.sources.add[0].alias, "New Channel");
        assert_eq!(plan.sources.update_alias[0].alias, "Renamed Channel");
        assert_eq!(plan.sources.remove, vec![del_ch]);
        assert_eq!(plan.watch_history.put[0].entry_key, "chA/tt1");
        assert_eq!(plan.watch_history.put[0].updated_at, 1_700_000_200_000);
        assert_eq!(plan.watch_history.remove, vec!["chA/ttDel"]);
        let music = plan.music_state.apply.expect("musicState.apply");
        assert_eq!(music.track_key, "t2");
        assert_eq!(music.order, vec![1, 0]);
        assert_eq!(music.repeat_mode, "all");
        assert!(!plan.music_state.deferred);
        assert_eq!(plan.discover_creators.follow[0].id, "UC_NEW");
        assert_eq!(plan.discover_creators.remove[0].id, "UC_GONE");
        assert_eq!(plan.access_keys.add[0].epoch, 2);
        assert_eq!(plan.access_keys.remove.len(), 1);
        let slsk = plan.soulseek.apply.expect("soulseek.apply");
        assert_eq!(slsk.username, "alice");
        assert_eq!(slsk.password.as_deref(), Some("local-secret-password"));
        assert!(slsk.share_public_music);
        assert!(plan.visited_shelves.changed);
        assert_eq!(plan.visited_shelves.list[0].track_count, Some(44));
        assert_eq!(plan.visited_shelves.list[1].track_count, None);
        assert!(plan.network_prefs.restart_needed);
        assert!(plan.network_prefs.apply.expect("networkPrefs.apply").private_routing);
    }

    #[test]
    fn account_merge_plan_handles_nullable_and_deferred_fields() {
        let payload = json!({
            "sources": { "add": [], "updateAlias": [], "remove": [] },
            "watchHistory": { "put": [], "remove": [] },
            "musicState": { "apply": null, "deferred": true },
            "discoverCreators": { "follow": [], "remove": [] },
            "accessKeys": { "add": [], "remove": [] },
            "soulseek": { "apply": null },
            "visitedShelves": { "list": [], "changed": false },
            "networkPrefs": { "apply": null, "restartNeeded": false }
        });
        let plan: AccountMergePlan = serde_json::from_value(payload).expect("deferred AccountMergePlan");
        assert!(plan.music_state.apply.is_none());
        assert!(plan.music_state.deferred);
        assert!(plan.soulseek.apply.is_none());
        assert!(!plan.visited_shelves.changed);
        assert!(plan.network_prefs.apply.is_none());
        assert!(!plan.network_prefs.restart_needed);
    }
}
