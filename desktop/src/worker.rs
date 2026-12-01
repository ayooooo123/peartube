//! The P2P worker: the relay's own core, reached in newline-delimited JSON.
//! The default build runs `worklet/worker.js` in a Bare worklet (bare-kit) over
//! its IPC pipes; `--features engine-rust` runs the same lines in the pinned
//! peartube-native engine through its C ABI (peartube_native.h). worker.js
//! documents the messages.

use std::collections::HashMap;
#[cfg(not(feature = "engine-rust"))]
use std::collections::VecDeque;
use std::ffi::c_void;
#[cfg(not(feature = "engine-rust"))]
use std::ffi::{c_char, c_int};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};

use futures_channel::{mpsc, oneshot};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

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

/// State shared with the engine's output thread.
#[derive(Default)]
struct Shared {
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    subscribers: Mutex<Vec<mpsc::UnboundedSender<Event>>>,
}

/// Why a line did not reach the engine.
enum TransportError {
    /// The engine is gone; no more replies will come.
    Stopped,
    /// The engine rejected this line but still runs. Only the Rust engine reports one.
    #[cfg_attr(not(feature = "engine-rust"), allow(dead_code))]
    Rejected(String),
}

// The JS engine: bare-kit 3's C API (include/bare-kit.h in the framework).

#[cfg(not(feature = "engine-rust"))]
#[repr(C)]
struct BareWorklet {
    _opaque: [u8; 0],
}

#[cfg(not(feature = "engine-rust"))]
#[repr(C)]
struct BareIpcPoll {
    _private: [u8; 0],
}

#[cfg(not(feature = "engine-rust"))]
type IpcPollCb = extern "C" fn(*mut BareIpcPoll, c_int);

#[cfg(not(feature = "engine-rust"))]
const IPC_READABLE: c_int = 0x1;
#[cfg(not(feature = "engine-rust"))]
const IPC_WRITABLE: c_int = 0x2;
#[cfg(not(feature = "engine-rust"))]
const IPC_WOULD_BLOCK: c_int = -1;

#[cfg(not(feature = "engine-rust"))]
#[repr(C)]
struct BareIpc {
    _opaque: [u8; 0],
}

#[cfg(not(feature = "engine-rust"))]
unsafe extern "C" {
    fn bare_worklet_create(options: *const c_void, result: *mut *mut BareWorklet) -> c_int;
    fn bare_worklet_start(worklet: *mut BareWorklet, filename: *const c_char, source: *const c_void, len: usize, argc: c_int, argv: *const *const c_char) -> c_int;
    fn bare_worklet_suspend(worklet: *mut BareWorklet, linger: c_int);
    fn bare_worklet_resume(worklet: *mut BareWorklet);
    fn bare_ipc_create(worklet: *mut BareWorklet, result: *mut *mut BareIpc) -> c_int;
    fn bare_ipc_read(ipc: *mut BareIpc, data: *mut c_void, len: usize) -> c_int;
    fn bare_ipc_write(ipc: *mut BareIpc, data: *const c_void, len: usize) -> c_int;
    fn bare_ipc_poll_create(ipc: *mut BareIpc, result: *mut *mut BareIpcPoll) -> c_int;
    fn bare_ipc_poll_start(poll: *mut BareIpcPoll, events: c_int, cb: IpcPollCb) -> c_int;
    fn bare_ipc_poll_stop(poll: *mut BareIpcPoll) -> c_int;
    fn bare_ipc_poll_set_data(poll: *mut BareIpcPoll, data: *mut c_void);
    fn bare_ipc_poll_get_data(poll: *mut BareIpcPoll) -> *mut c_void;
}

// The Rust engine: the six pt_* functions of peartube_native.h, ABI 1.

#[cfg(feature = "engine-rust")]
const ABI_VERSION: u32 = 1;
#[cfg(feature = "engine-rust")]
const PT_OK: i32 = 0;
#[cfg(feature = "engine-rust")]
const PT_ERR_UNKNOWN_HANDLE: i32 = 4;
#[cfg(feature = "engine-rust")]
const PT_ERR_BACKEND: i32 = 5;

#[cfg(feature = "engine-rust")]
type LineCallback = extern "C" fn(*mut c_void, *const u8, usize);

#[cfg(feature = "engine-rust")]
unsafe extern "C" {
    fn pt_abi_version() -> u32;
    fn pt_init(config: *const u8, config_len: usize, on_line: LineCallback, user_data: *mut c_void, out_handle: *mut *mut c_void) -> i32;
    fn pt_send_line(handle: *mut c_void, line: *const u8, len: usize) -> i32;
    fn pt_suspend(handle: *mut c_void, linger_ms: u64);
    fn pt_resume(handle: *mut c_void);
    fn pt_shutdown(handle: *mut c_void);
}

/// The line callback runs on the engine's output thread, with bytes borrowed
/// only for the call: copy them out before dispatching.
#[cfg(feature = "engine-rust")]
extern "C" fn engine_line(user_data: *mut c_void, line: *const u8, len: usize) {
    if user_data.is_null() || (line.is_null() && len > 0) {
        return;
    }
    let shared = unsafe { &*(user_data as *const Shared) };
    let bytes = unsafe { std::slice::from_raw_parts(line, len) };
    for line in bytes.split(|&byte| byte == b'\n').filter(|line| !line.is_empty()) {
        shared.dispatch(line);
    }
}

#[cfg(not(feature = "engine-rust"))]
struct IpcCtx {
    shared: Arc<Shared>,
    ipc: *mut BareIpc,
    poll: *mut BareIpcPoll,
    outbox: Mutex<VecDeque<Vec<u8>>>,
    buffered: Mutex<Vec<u8>>,
    writing: Mutex<()>,
}

#[cfg(not(feature = "engine-rust"))]
unsafe impl Send for IpcCtx {}
#[cfg(not(feature = "engine-rust"))]
unsafe impl Sync for IpcCtx {}

#[cfg(not(feature = "engine-rust"))]
extern "C" fn ipc_callback(poll: *mut BareIpcPoll, events: c_int) {
    let data = unsafe { bare_ipc_poll_get_data(poll) } as *const IpcCtx;
    if data.is_null() {
        return;
    }
    let ctx = unsafe { &*data };
    if events & IPC_READABLE != 0 {
        ctx.read_all();
    }
    if events & IPC_WRITABLE != 0 {
        let _ = ctx.flush();
    }
}

#[cfg(not(feature = "engine-rust"))]
impl IpcCtx {
    fn watch(&self, writable: bool) {
        unsafe {
            bare_ipc_poll_stop(self.poll);
            let events = IPC_READABLE | if writable { IPC_WRITABLE } else { 0 };
            bare_ipc_poll_start(self.poll, events, ipc_callback);
        }
    }

    fn read_all(&self) {
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = unsafe { bare_ipc_read(self.ipc, chunk.as_mut_ptr().cast(), chunk.len()) };
            if n > 0 {
                let mut buffered = self.buffered.lock();
                buffered.extend_from_slice(&chunk[..n as usize]);
                while let Some(end) = buffered.iter().position(|&b| b == b'\n') {
                    let line: Vec<u8> = buffered.drain(..=end).collect();
                    drop(buffered);
                    self.shared.dispatch(&line[..end]);
                    buffered = self.buffered.lock();
                }
                continue;
            }
            if n == IPC_WOULD_BLOCK {
                break;
            }
            self.shared.pending.lock().clear();
            self.shared.broadcast(Event::Exited);
            break;
        }
    }

    fn flush(&self) -> Result<(), String> {
        let _writer = self.writing.lock();
        loop {
            let front = self.outbox.lock().front().cloned();
            let Some(bytes) = front else {
                self.watch(false);
                return Ok(());
            };
            let n = unsafe { bare_ipc_write(self.ipc, bytes.as_ptr().cast(), bytes.len()) };
            if n >= 0 {
                let mut outbox = self.outbox.lock();
                if let Some(entry) = outbox.front_mut() {
                    entry.drain(..(n as usize).min(entry.len()));
                    if entry.is_empty() {
                        outbox.pop_front();
                    }
                }
                continue;
            }
            if n == IPC_WOULD_BLOCK {
                self.watch(true);
                return Ok(());
            }
            return Err("The P2P worker stopped".to_string());
        }
    }

    fn send(&self, bytes: &[u8]) -> Result<(), TransportError> {
        let _writer = self.writing.lock();
        let n = unsafe { bare_ipc_write(self.ipc, bytes.as_ptr().cast(), bytes.len()) };
        if n >= 0 {
            if n as usize == bytes.len() {
                return Ok(());
            }
            self.outbox.lock().push_back(bytes[n as usize..].to_vec());
        } else if n == IPC_WOULD_BLOCK {
            self.outbox.lock().push_back(bytes.to_vec());
        } else {
            return Err(TransportError::Stopped);
        }
        self.watch(true);
        Ok(())
    }
}

/// The worklet handle is only passed to bare-kit calls, which are thread safe;
/// everything else is behind a Mutex or atomic.
#[cfg(not(feature = "engine-rust"))]
struct Transport {
    worklet: *mut BareWorklet,
    ctx: Arc<IpcCtx>,
}

#[cfg(not(feature = "engine-rust"))]
unsafe impl Send for Transport {}
#[cfg(not(feature = "engine-rust"))]
unsafe impl Sync for Transport {}

#[cfg(not(feature = "engine-rust"))]
impl Transport {
    fn start(shared: &Arc<Shared>) -> Result<Transport, String> {
        let (worklet, ipc, poll) = unsafe {
            // A write to a closed socket or pipe must fail with EPIPE, not kill the app.
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
            let mut worklet = std::ptr::null_mut();
            // Default options: the heap limit follows the machine's memory.
            check(bare_worklet_create(std::ptr::null(), &mut worklet), "create")?;
            // The ipc exists before the worker runs, so nothing it writes at start is missed.
            let mut ipc = std::ptr::null_mut();
            check(bare_ipc_create(worklet, &mut ipc), "IPC create")?;
            let mut poll = std::ptr::null_mut();
            check(bare_ipc_poll_create(ipc, &mut poll), "IPC poll create")?;
            // Returns once the filename and source have been copied in.
            check(bare_worklet_start(worklet, c"/worker.bundle".as_ptr(), BUNDLE.as_ptr().cast(), BUNDLE.len(), 0, std::ptr::null()), "start")?;
            (worklet, ipc, poll)
        };
        let ctx = Arc::new(IpcCtx {
            shared: shared.clone(),
            ipc,
            poll,
            outbox: Mutex::new(VecDeque::new()),
            buffered: Mutex::new(Vec::new()),
            writing: Mutex::new(()),
        });
        unsafe {
            bare_ipc_poll_set_data(poll, Arc::as_ptr(&ctx) as *const c_void as *mut c_void);
            check(bare_ipc_poll_start(poll, IPC_READABLE, ipc_callback), "IPC poll start")?;
        }
        Ok(Transport { worklet, ctx })
    }

    fn send(&self, line: &[u8]) -> Result<(), TransportError> {
        self.ctx.send(line)
    }

    fn suspend(&self, linger_ms: u64) {
        unsafe { bare_worklet_suspend(self.worklet, linger_ms.min(c_int::MAX as u64) as c_int) }
    }

    fn resume(&self) {
        unsafe { bare_worklet_resume(self.worklet) }
    }
}

/// The engine handle, shut down when the worker goes away. Its line callback
/// only dispatches, so this never runs on the engine's own output thread.
#[cfg(feature = "engine-rust")]
struct Transport {
    handle: *mut c_void,
}

#[cfg(feature = "engine-rust")]
unsafe impl Send for Transport {}
#[cfg(feature = "engine-rust")]
unsafe impl Sync for Transport {}

#[cfg(feature = "engine-rust")]
impl Drop for Transport {
    fn drop(&mut self) {
        // Delivers every line already queued, then stops; no callback after it.
        unsafe { pt_shutdown(self.handle) }
    }
}

#[cfg(feature = "engine-rust")]
impl Transport {
    fn start(shared: &Arc<Shared>) -> Result<Transport, String> {
        // A write to a closed socket must fail with EPIPE, not kill the app.
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        }
        let version = unsafe { pt_abi_version() };
        if version != ABI_VERSION {
            return Err(format!("The pinned Rust engine speaks ABI {version}, but this app needs ABI {ABI_VERSION}: re-pin native.lock"));
        }
        // Defaults: the loopback API on the app's port. The init line sets where
        // casting keeps its identity.
        let config = b"{}";
        let mut handle = std::ptr::null_mut();
        let user_data = Arc::as_ptr(shared) as *mut c_void;
        let status = unsafe { pt_init(config.as_ptr(), config.len(), engine_line, user_data, &mut handle) };
        if status != PT_OK {
            return Err(format!("The Rust engine could not start ({status})"));
        }
        eprintln!("PearTube: peartube-native engine ABI {version}");
        Ok(Transport { handle })
    }

    fn send(&self, line: &[u8]) -> Result<(), TransportError> {
        let status = unsafe { pt_send_line(self.handle, line.as_ptr(), line.len()) };
        match status {
            PT_OK => Ok(()),
            // The engine has gone: fail every waiting call, like a closed IPC.
            PT_ERR_UNKNOWN_HANDLE | PT_ERR_BACKEND => Err(TransportError::Stopped),
            code => Err(TransportError::Rejected(format!("The Rust engine rejected a line ({code})"))),
        }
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
    next_id: AtomicU64,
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
        let shared = Arc::new(Shared::default());
        let transport = Transport::start(&shared)?;
        let worker = Worker { transport, next_id: AtomicU64::new(1), shared };
        // First line, ahead of any call: casting works before (and between) node starts.
        let mut init = serde_json::to_vec(&json!({ "id": 0, "method": "init", "params": { "castStorage": STORE_DIR.join("cast").to_string_lossy() } }))
            .map_err(|err| err.to_string())?;
        init.push(b'\n');
        worker.send_line(&init)?;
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

    pub async fn start(&self, settings: &Settings) -> Result<Status, String> {
        self.start_with_options(settings, None, None, false).await
    }

    pub async fn start_founding(&self, settings: &Settings) -> Result<Status, String> {
        let default_folder = resolve_default_folder(settings, None, has_linked_account_storage());
        let mut settings_json = serde_json::to_value(settings).map_err(|e| e.to_string())?;
        if let Some(obj) = settings_json.as_object_mut() {
            obj.insert("found".to_string(), json!(true));
        }
        let params = json!({
            "trackersDir": STORE_DIR.join("trackers").to_string_lossy(),
            "defaultFolder": default_folder,
            "settings": settings_json,
            "useReceiverKey": false,
        });
        parse(self.call("start", params).await?)
    }

    pub async fn start_with_seed(&self, settings: &Settings, master_seed: Option<&str>) -> Result<Status, String> {
        self.start_with_options(settings, master_seed, None, false).await
    }

    pub async fn start_with_options(
        &self,
        settings: &Settings,
        master_seed: Option<&str>,
        vault_key: Option<&str>,
        use_receiver_key: bool,
    ) -> Result<Status, String> {
        let default_folder = resolve_default_folder(settings, master_seed, has_linked_account_storage());
        let mut params = json!({
            "trackersDir": STORE_DIR.join("trackers").to_string_lossy(),
            "defaultFolder": default_folder,
            "settings": settings,
            "useReceiverKey": use_receiver_key,
        });
        if let Some(seed) = master_seed.filter(|s| !s.is_empty()) {
            params["masterSeed"] = Value::String(seed.to_string());
        }
        if let Some(vk) = vault_key.filter(|s| !s.is_empty()) {
            params["vaultKey"] = Value::String(vk.to_string());
        }
        let status: Status = parse(self.call("start", params).await?)?;
        eprintln!("PearTube: node started, channel {} tracker {}", status.channel, status.tracker);
        Ok(status)
    }

    pub async fn normalize_settings(&self, raw: Value, require_channel: bool) -> Result<Settings, String> {
        let res = self.call("normalizeSettings", json!({ "settings": raw, "requireChannel": require_channel })).await?;
        parse(res)
    }

    /// Applies the playback cache ceiling without restarting the engine.
    pub async fn set_cache_max(&self, max_bytes: u64) -> Result<u64, String> {
        let value = self.call("setCacheMax", json!({ "maxBytes": max_bytes })).await?;
        Ok(value.get("cacheMaxBytes").and_then(Value::as_u64).unwrap_or(0))
    }

    pub async fn status(&self) -> Result<Status, String> {
        parse(self.call("status", json!({})).await?)
    }

    /// Every entry for `id`, or the whole subscribed catalog when `id` is None.
    pub async fn search(&self, id: Option<&str>) -> Result<Vec<Entry>, String> {
        parse(self.call("search", json!({ "id": id })).await?)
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
        parse(self.call("openUri", json!({ "uri": uri })).await?)
    }

    /// Relays this app does not follow, searched by words in any order. The same query again within 10 s returns
    /// the answers that arrived since; after that it asks the relays again.
    pub async fn search_global(&self, query: &str) -> Result<Vec<GlobalHit>, String> {
        parse(self.call("searchGlobal", json!({ "query": query })).await?)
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
        parse(self.call("identity", json!({ "revealMnemonic": reveal_mnemonic })).await?)
    }
    pub async fn vault_status(&self) -> Result<VaultStatus, String> {
        parse(self.call("vaultStatus", json!({})).await?)
    }
    pub async fn vault_setup(&self, params: Value) -> Result<VaultSetupResult, String> {
        parse(self.call("vaultSetup", params).await?)
    }
    pub async fn vault_unlock(&self, params: Value) -> Result<VaultUnlockResult, String> {
        parse(self.call("vaultUnlock", params).await?)
    }
    pub async fn vault_lock(&self) -> Result<VaultStatus, String> {
        parse(self.call("vaultLock", json!({})).await?)
    }
    pub async fn vault_seal_pending(&self, record: Value) -> Result<VaultSealResult, String> {
        parse(self.call("vaultSealPending", json!({ "record": record })).await?)
    }
    pub async fn account_sync_status(&self) -> Result<AccountSyncStatus, String> {
        parse(self.call("accountSyncStatus", json!({})).await?)
    }
    pub async fn account_state(&self) -> Result<AccountState, String> {
        parse(self.call("accountState", json!({})).await?)
    }
    pub async fn account_merge_plan(&self, local_snapshot: Value) -> Result<AccountMergePlan, String> {
        parse(self.call("accountMergePlan", json!({ "localSnapshot": local_snapshot })).await?)
    }
    pub async fn account_put(&self, key: &str, value: Value) -> Result<Value, String> {
        self.call("accountPut", json!({ "key": key, "value": value })).await
    }
    pub async fn account_delete(&self, key: &str) -> Result<Value, String> {
        self.call("accountDelete", json!({ "key": key })).await
    }
    pub async fn pair_start(&self, params: Value) -> Result<PairStatus, String> {
        parse(self.call("pairStart", params).await?)
    }
    pub async fn pair_cancel(&self) -> Result<PairStatus, String> {
        parse(self.call("pairCancel", json!({})).await?)
    }
    pub async fn pair_status(&self) -> Result<PairStatus, String> {
        parse(self.call("pairStatus", json!({})).await?)
    }
    pub async fn pair_approve(&self, request_id: &str) -> Result<Value, String> {
        self.call("pairApprove", json!({ "requestId": request_id })).await
    }
    pub async fn pair_deny(&self, request_id: &str) -> Result<Value, String> {
        self.call("pairDeny", json!({ "requestId": request_id })).await
    }
    pub async fn pair_join(&self, params: Value) -> Result<PairJoinResult, String> {
        parse(self.call("pairJoin", params).await?)
    }
    pub async fn generate_recovery_phrase(&self, word_count: u8) -> Result<RecoveryPhraseDraft, String> {
        parse(self.call("generateRecoveryPhrase", json!({ "wordCount": word_count })).await?)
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
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut line) = serde_json::to_vec(&json!({ "id": id, "method": "vaultLock", "params": {} })) {
            line.push(b'\n');
            let _ = self.send_line(&line);
        }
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
        parse(self.call("castStatus", json!({})).await?)
    }

    pub async fn cast_pair(&self, params: Value) -> Result<CastStatus, String> {
        parse(self.call("castPair", params).await?)
    }

    pub async fn cast_remove(&self, id: &str) -> Result<CastStatus, String> {
        parse(self.call("castRemove", json!({ "id": id })).await?)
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
        parse(self.call("castPlay", params).await?)
    }

    pub async fn cast_control(&self, params: Value) -> Result<CastStatus, String> {
        parse(self.call("castControl", params).await?)
    }

    pub async fn cast_stop(&self, stop_playback: bool) -> Result<CastStatus, String> {
        parse(self.call("castStop", json!({ "stopPlayback": stop_playback })).await?)
    }

    pub async fn receiver_start(&self, name: &str, open_auth: bool) -> Result<ReceiverInfo, String> {
        self.receiver_start_with_options(name, open_auth, None, None, None).await
    }

    pub async fn receiver_start_with_options(
        &self,
        name: &str,
        open_auth: bool,
        settings: Option<&Settings>,
        vault_key: Option<&str>,
        master_seed: Option<&str>,
    ) -> Result<ReceiverInfo, String> {
        let mut params = json!({
            "name": name,
            "openAuth": open_auth,
        });
        if let Some(s) = settings {
            params["settings"] = serde_json::to_value(s).map_err(|e| e.to_string())?;
        }
        if let Some(vk) = vault_key.filter(|s| !s.is_empty()) {
            params["vaultKey"] = Value::String(vk.to_string());
        }
        if let Some(seed) = master_seed.filter(|s| !s.is_empty()) {
            params["masterSeed"] = Value::String(seed.to_string());
        }
        parse(self.call("receiverStart", params).await?)
    }

    pub async fn receiver_report_state(&self, state: Value) -> Result<(), String> {
        self.call("receiverReportState", json!({ "state": state })).await.map(drop)
    }
    pub fn subscribe(&self) -> mpsc::UnboundedReceiver<Event> {
        let (tx, rx) = mpsc::unbounded();
        self.shared.subscribers.lock().push(tx);
        rx
    }

    async fn call(&self, method: &str, params: Value) -> Reply {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.shared.pending.lock().insert(id, tx);
        let mut line = serde_json::to_vec(&json!({ "id": id, "method": method, "params": params })).map_err(|err| err.to_string())?;
        line.push(b'\n');
        if let Err(err) = self.send_line(&line) {
            self.shared.pending.lock().remove(&id);
            return Err(err);
        }
        rx.await.map_err(|_| "The P2P worker stopped".to_string())?
    }

    fn send_line(&self, line: &[u8]) -> Result<(), String> {
        match self.transport.send(line) {
            Ok(()) => Ok(()),
            Err(TransportError::Stopped) => {
                // The engine is gone: fail every waiting call rather than hang one.
                self.shared.pending.lock().clear();
                self.shared.broadcast(Event::Exited);
                Err("The P2P worker stopped".to_string())
            }
            Err(TransportError::Rejected(err)) => Err(err),
        }
    }
}

impl Shared {

    fn dispatch(&self, line: &[u8]) {
        let msg = match serde_json::from_slice::<Value>(line) {
            Ok(msg) => msg,
            Err(err) => {
                // The reply's id is unreadable too: fail every waiting call rather than hang one.
                let error = format!("Unreadable message from the P2P worker: {err}");
                for (_, reply) in self.pending.lock().drain() {
                    let _ = reply.send(Err(error.clone()));
                }
                return self.broadcast(Event::Fatal(error));
            }
        };
        if let Some(id) = msg.get("id").and_then(Value::as_u64) {
            let Some(reply) = self.pending.lock().remove(&id) else { return };
            let result = match msg.get("error") {
                Some(error) => Err(error.as_str().unwrap_or("Unknown worker error").to_string()),
                None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = reply.send(result);
        } else {
            match msg.get("event").and_then(Value::as_str) {
                Some("update") => self.broadcast(Event::Update),
                Some("sources") => {
                    if let Ok(list) = serde_json::from_value::<Vec<SourceSpec>>(msg.get("sources").cloned().unwrap_or(Value::Null)) {
                        self.broadcast(Event::Sources(list));
                    }
                    self.broadcast(Event::Update);
                }
                Some("cast") => {
                    if let Ok(st) = serde_json::from_value::<CastStatus>(msg.get("cast").cloned().unwrap_or(Value::Null)) {
                        self.broadcast(Event::Cast(st));
                    }
                }
                Some("vault") => {
                    if let Ok(st) = serde_json::from_value::<VaultStatus>(msg.get("vault").cloned().unwrap_or(Value::Null)) {
                        self.broadcast(Event::Vault(st));
                    }
                }
                Some("account") => {
                    self.broadcast(Event::Account);
                }
                Some("pair") => {
                    if let Ok(st) = serde_json::from_value::<PairStatus>(msg.get("pair").cloned().unwrap_or(Value::Null)) {
                        self.broadcast(Event::Pair(st));
                    }
                }
                Some("receiverCommand") => {
                    if let Ok(cmd) = serde_json::from_value::<ReceiverCommand>(msg.get("command").cloned().unwrap_or(Value::Null)) {
                        self.broadcast(Event::ReceiverCommand(cmd));
                    }
                }
                Some("fatal") => self.broadcast(Event::Fatal(msg["error"].as_str().unwrap_or("").to_string())),
                _ => {}
            }
        }
    }

    fn broadcast(&self, event: Event) {
        self.subscribers.lock().retain(|tx| tx.unbounded_send(event.clone()).is_ok());
    }
}

#[cfg(not(feature = "engine-rust"))]
fn check(code: c_int, what: &str) -> Result<(), String> {
    if code == 0 { Ok(()) } else { Err(format!("bare-kit {what} failed ({code})")) }
}


fn parse<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|err| format!("Unexpected reply from the P2P worker: {err}"))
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

/// Chooses the `defaultFolder` passed to `worklet/worker.js` `start`.
/// When a device linked via recovery phrase (leaving `settings.tracker` empty on disk)
/// restarts with `trackers/linked/` present, return `"linked"` so `nodeOptions`
/// reopens the linked identity instead of falling back to `"default"`.
pub fn resolve_default_folder(
    settings: &Settings,
    master_seed: Option<&str>,
    has_linked_storage: bool,
) -> &'static str {
    let has_tracker = !settings.tracker.trim().is_empty();
    let has_mnemonic = !settings.mnemonic.trim().is_empty();
    let has_seed = master_seed.is_some_and(|s| !s.trim().is_empty());
    if !has_tracker && !has_mnemonic && !has_seed && has_linked_storage {
        "linked"
    } else {
        "default"
    }
}

/// Returns `true` when linked multi-device account storage (`trackers/linked/identity.json` or `vault.enc`) exists.
pub fn has_linked_account_storage() -> bool {
    STORE_DIR.join("trackers/linked/identity.json").is_file()
        || STORE_DIR.join("trackers/linked/vault.enc").is_file()
}

/// Where the app keeps its settings and the engine's unpacked assets: the same
/// place the Dioxus app used, so an upgrade keeps them. PEARTUBE_STORAGE
/// overrides this and STORE_DIR.
pub static DATA_DIR: LazyLock<PathBuf> = LazyLock::new(|| {
    app_dir(&format!("Library/Application Support/{}", app_dir_name()))
});

/// Where each tracker's Corestore lives. The app only reads, so its stores hold
/// nothing peers cannot serve again, and they can be large: keep them out of
/// backups (Time Machine skips Library/Caches).
static STORE_DIR: LazyLock<PathBuf> = LazyLock::new(|| {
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
