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
#[cfg(not(feature = "engine-rust"))]
use std::time::Duration;

use bare_rpc::{BoxFuture, CancelSignal, Options as RpcOptions, OutgoingStream, RemoteError, Rpc};
use bytes::Bytes;
use futures_channel::{mpsc, oneshot};
use parking_lot::Mutex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc as tokio_mpsc;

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

/// The P2P worker, once the app has launched: the library move has finished and the launch's engine start (see
/// `launch`) has returned. Waits without blocking the calling thread, so no caller (a launch link, a refresh) ever sees
/// a half-moved folder or an engine that is moved but not yet started.
pub async fn worker() -> Result<&'static Worker, String> {
    begin_library_move();
    LAUNCHER.ready().await;
    WORKER.as_ref().map_err(Clone::clone)
}

/// `worker()` for threads that may block (the local API server, media readers, downloads); never the UI thread. Until
/// the app has launched it blocks.
pub fn worker_blocking() -> Result<&'static Worker, String> {
    begin_library_move();
    LAUNCHER.ready_blocking();
    WORKER.as_ref().map_err(Clone::clone)
}

/// The app's launch turn: the worker after the library move, ahead of every `worker()` caller. The launch starts the
/// engine (or decides there is nothing to start) and drops this; only then do `worker()` callers get the worker. Each
/// app takes it once at startup; a later call waits for the first launch and holds nobody back.
pub struct Launch {
    worker: Result<&'static Worker, String>,
    _turn: LaunchTurn<'static>,
}

impl Launch {
    pub fn worker(&self) -> Result<&'static Worker, String> {
        self.worker.clone()
    }
}

/// Waits for the library move, then hands out the launch turn.
pub async fn launch() -> Launch {
    begin_library_move();
    let turn = LAUNCHER.launch().await;
    Launch { worker: WORKER.as_ref().map_err(Clone::clone), _turn: turn }
}

/// Immediately sends `vaultLock` to the running worker (without spawning a new worker if none was started).
pub fn lock_vault_if_running() {
    if !WORKER_STARTED.load(Ordering::SeqCst) {
        return;
    }
    if let Ok(w) = WORKER.as_ref() {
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
        worker.control_call_blocking("init", json!({ "castStorage": storage().cast.to_string_lossy() }))?;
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
        let mut settings_json = serde_json::to_value(settings).map_err(|e| e.to_string())?;
        if let Some(obj) = settings_json.as_object_mut() {
            obj.insert("found".to_string(), json!(true));
        }
        let params = json!({
            "storageDir": storage().engine.to_string_lossy(),
            "settings": settings_json,
            "accountScopedDiscover": true,
            "useReceiverKey": false,
        });
        self.call_as("start", params).await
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
        let mut params = json!({
            "storageDir": storage().engine.to_string_lossy(),
            "settings": settings,
            "accountScopedDiscover": true,
            "useReceiverKey": use_receiver_key,
        });
        if let Some(seed) = master_seed.filter(|s| !s.is_empty()) {
            params["masterSeed"] = Value::String(seed.to_string());
        }
        if let Some(vk) = vault_key.filter(|s| !s.is_empty()) {
            params["vaultKey"] = Value::String(vk.to_string());
        }
        let status: Status = self.call_as("start", params).await?;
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
    pub async fn migrate_local_library(&self, source: &str) -> Result<Value, String> {
        self.call("migrateLocalLibrary", json!({ "sourceChannel": source })).await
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
/// Must be called before `DATA_DIR`, `begin_library_move()`, or `worker()` is accessed. Defaults to `"PearTube"`.
pub fn set_app_dir_name(name: &'static str) {
    let _ = APP_DIR_NAME.set(name);
}

fn app_dir_name() -> &'static str {
    APP_DIR_NAME.get().copied().unwrap_or("PearTube")
}

/// The engine folder (`<DATA_DIR>/node`) both engines get as `storageDir`. It holds
/// identity.json, vault.enc, the user's own channel and the only copy of unseeded
/// uploads, so it lives in Application Support, never in Caches.
pub fn node_storage_dir() -> PathBuf {
    DATA_DIR.join("node")
}

/// Where the engine folder lived before it moved out of Caches.
fn legacy_node_storage_dir() -> PathBuf {
    CACHE_DIR.join("node")
}

/// Every folder the desktop app kept in `Caches/<app>` that the user cannot get back from peers, in the order they
/// move. `trackers/` is the layout before #769 (Dioxus and GPUI alike): one Corestore per account folder, which the
/// worklet adopts into `node/` from beside the `storageDir` it is given (worklet/helpers.js `adoptLegacyNodeStore`),
/// so it must sit beside the new `node/`. `cast/` holds the casting identity: a receiver's key pair and paired senders.
const LEGACY_FOLDERS: [&str; 3] = ["trackers", "cast", "node"];

/// Where the engine folder and the casting state live, once the move out of Caches has run.
struct Storage {
    engine: PathBuf,
    cast: PathBuf,
}

/// The one-time move out of Caches, run once by `begin_library_move` on a background thread. Whatever fails stays
/// where it was, is opened there, and the next launch tries again.
static STORAGE: LazyLock<Storage> = LazyLock::new(|| {
    let (old, new) = (legacy_node_storage_dir(), node_storage_dir());
    if let Err(err) = move_engine_dir(&old, &new, &|from, to| std::fs::rename(from, to)) {
        eprintln!("PearTube: the library move out of Caches stopped: {err}; the next launch tries again");
    }
    Storage {
        engine: pick_engine_dir(&old, &new),
        cast: pick_dir(&CACHE_DIR.join("cast"), &DATA_DIR.join("cast")),
    }
});

/// Opens once; until then callers wait, in arrival order, without failing.
struct Gate {
    open: AtomicBool,
    waiters: parking_lot::Mutex<Vec<futures_channel::oneshot::Sender<()>>>,
    blocked: parking_lot::Condvar,
}

impl Gate {
    const fn new() -> Self {
        Self {
            open: AtomicBool::new(false),
            waiters: parking_lot::const_mutex(Vec::new()),
            blocked: parking_lot::Condvar::new(),
        }
    }

    fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    fn open(&self) {
        self.open.store(true, Ordering::SeqCst);
        let mut waiters = self.waiters.lock();
        for waiter in waiters.drain(..) {
            let _ = waiter.send(());
        }
        self.blocked.notify_all();
    }

    fn opened_blocking(&self) {
        let mut waiters = self.waiters.lock();
        while !self.is_open() {
            self.blocked.wait(&mut waiters);
        }
    }

    async fn opened(&self) {
        let done = {
            let mut waiters = self.waiters.lock();
            if self.is_open() {
                return;
            }
            let (tx, rx) = futures_channel::oneshot::channel();
            waiters.push(tx);
            rx
        };
        let _ = done.await;
    }
}

/// The order every engine caller waits for: the library move, then the launch's engine start.
struct Launcher {
    moved: Gate,
    started: Gate,
    claimed: AtomicBool,
}

/// Held by the launch; dropping it (start returned, failed, or nothing to start) lets every waiting caller in.
struct LaunchTurn<'a> {
    started: Option<&'a Gate>,
}

impl Drop for LaunchTurn<'_> {
    fn drop(&mut self) {
        if let Some(started) = self.started {
            started.open();
        }
    }
}

impl Launcher {
    const fn new() -> Self {
        Self { moved: Gate::new(), started: Gate::new(), claimed: AtomicBool::new(false) }
    }

    async fn launch(&self) -> LaunchTurn<'_> {
        self.moved.opened().await;
        if self.claimed.swap(true, Ordering::SeqCst) {
            self.started.opened().await;
            return LaunchTurn { started: None };
        }
        LaunchTurn { started: Some(&self.started) }
    }

    async fn ready(&self) {
        self.moved.opened().await;
        self.started.opened().await;
    }

    fn ready_blocking(&self) {
        self.moved.opened_blocking();
        self.started.opened_blocking();
    }
}

static LAUNCHER: Launcher = Launcher::new();

/// Handles opened links one at a time, in arrival order: each link's engine request and its result finish before the
/// next link starts, so a slow earlier link can never land after (and override) a newer one. A queue, not "newest
/// cancels older": dropping a future does not undo what the engine already did for that link (a watch it registered,
/// an access key it added), so every link runs to completion and the newest one lands last.
pub struct LinkQueue {
    tail: Mutex<Option<futures_util::future::Shared<oneshot::Receiver<()>>>>,
    /// Links waiting or running.
    held: std::sync::atomic::AtomicUsize,
}

/// A link's turn; dropping it (the link finished, failed or was abandoned) lets the next link start.
pub struct LinkTurn {
    _done: oneshot::Sender<()>,
    _held: Held,
}

/// Counts one link in the queue from the moment it arrives; dropping it on any exit path (done, error, abandoned
/// before its turn) counts it out.
struct Held(&'static LinkQueue);

/// The pairing task owns the link's turn through startup, approval and the account
/// switch. A manually entered code has no turn. Every error releases it too.
pub async fn join_pair_invite<T: Future<Output = ()>>(
    _turn: Option<LinkTurn>,
    uri: String,
    device_name: String,
    request: impl AsyncFnOnce(Value) -> Result<PairJoinResult, String>,
    finish: impl FnOnce(Result<PairJoinResult, String>) -> Option<T>,
) {
    let result = request(json!({ "uri": uri, "deviceName": device_name, "applyNow": false }))
        .await
        .and_then(|res| {
            if res.paired && (!res.master_seed.is_empty() || !res.mnemonic.is_empty()) {
                Ok(res)
            } else {
                Err("Pairing did not return account credentials.".into())
            }
        });
    if let Some(switch) = finish(result) {
        switch.await;
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.0.held.fetch_sub(1, Ordering::SeqCst);
    }
}

impl LinkQueue {
    pub const fn new() -> Self {
        Self { tail: parking_lot::const_mutex(None), held: std::sync::atomic::AtomicUsize::new(0) }
    }

    /// `true` while the queue holds any link, waiting or running: the app shows "Opening…" until the last one is done.
    pub fn busy(&self) -> bool {
        self.held.load(Ordering::SeqCst) > 0
    }

    /// Takes the link's place in line now, so call it when the link arrives; resolves once every earlier link is done.
    pub fn join(&'static self) -> impl Future<Output = LinkTurn> + use<> {
        self.held.fetch_add(1, Ordering::SeqCst);
        let held = Held(self);
        let (done, finished) = oneshot::channel();
        let earlier = self.tail.lock().replace(futures_util::FutureExt::shared(finished));
        async move {
            if let Some(earlier) = earlier {
                let _ = earlier.await;
            }
            LinkTurn { _done: done, _held: held }
        }
    }
}

/// This app's link queue (each app is its own process).
pub static LINKS: LinkQueue = LinkQueue::new();

fn storage() -> &'static Storage {
    &STORAGE
}

/// Starts the one-time library move on a background thread, so a long cross-volume copy never blocks the UI.
/// Idempotent; the apps call it first thing, and `worker()` and `worker_blocking()` call it too.
pub fn begin_library_move() {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let spawned = std::thread::Builder::new()
            .name("peartube-library-move".into())
            .spawn(finish_library_move);
        if spawned.is_err() {
            finish_library_move();
        }
    });
}

fn finish_library_move() {
    LazyLock::force(&STORAGE);
    LAUNCHER.moved.open();
}

/// `true` until the library move has finished; the apps show a "moving your library" state meanwhile.
pub fn library_moving() -> bool {
    !LAUNCHER.moved.is_open()
}

/// Resolves once the library move has finished, without blocking the calling thread.
pub async fn library_ready() {
    begin_library_move();
    LAUNCHER.moved.opened().await;
}

/// The folder to open after a move attempt: the new one unless the old one still holds data the move left behind.
fn pick_dir(old: &Path, new: &Path) -> PathBuf {
    if new.exists() || !old.exists() { new.to_path_buf() } else { old.to_path_buf() }
}

/// Like `pick_dir`, but with no `node/` anywhere the engine folder follows `trackers/`: the worklet only adopts an
/// account from the `trackers/` beside the folder it is given.
fn pick_engine_dir(old: &Path, new: &Path) -> PathBuf {
    let trackers_left_behind = match (old.parent(), new.parent()) {
        (Some(old_root), Some(new_root)) => old_root.join("trackers").exists() && !new_root.join("trackers").exists(),
        _ => false,
    };
    if !new.exists() && !old.exists() && trackers_left_behind { old.to_path_buf() } else { pick_dir(old, new) }
}

/// What `move_folder` found and did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EngineDirMove {
    /// Old and new are one path (PEARTUBE_STORAGE is set).
    Same,
    /// Neither folder exists: the engine starts fresh.
    Fresh,
    /// Only the new folder exists.
    AlreadyMoved,
    /// Renamed in one step on the same volume.
    Renamed,
    /// Copied across volumes, verified, then the old folder removed.
    Copied,
    /// A previous copy was complete; this run removed the old folder.
    FinishedCopy,
    /// Both exist without a finished-copy marker: nothing is merged or deleted.
    BothExist,
}

/// Inside the new folder while the old one still has to be deleted: the copy is complete.
const MOVE_MARKER: &str = ".moved-from-caches";

/// Moves the engine folder `old` (`<old root>/node`) to `new` (`<new root>/node`), and every other
/// `LEGACY_FOLDERS` entry from the old root to the new root, each with `move_folder`. Logs what each move did and
/// returns the engine folder's outcome; a failed folder is left where it was and the error is returned last.
fn move_engine_dir(
    old: &Path,
    new: &Path,
    rename: &dyn Fn(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<EngineDirMove> {
    let (Some(old_root), Some(new_root)) = (old.parent(), new.parent()) else {
        return Err(std::io::Error::other(format!("{} or {} has no parent folder", old.display(), new.display())));
    };
    let mut failed = None;
    let mut engine = Ok(EngineDirMove::Fresh);
    for name in LEGACY_FOLDERS {
        let (from, to) = if name == "node" {
            (old.to_path_buf(), new.to_path_buf())
        } else {
            (old_root.join(name), new_root.join(name))
        };
        let moved = move_folder(&from, &to, rename);
        match &moved {
            Ok(EngineDirMove::BothExist) => eprintln!(
                "PearTube: warning: {} and {} both exist; using {} and leaving {} untouched",
                to.display(),
                from.display(),
                to.display(),
                from.display()
            ),
            Ok(EngineDirMove::Renamed | EngineDirMove::Copied | EngineDirMove::FinishedCopy) => {
                eprintln!("PearTube: moved {} to {}", from.display(), to.display());
            }
            Ok(EngineDirMove::Same | EngineDirMove::Fresh | EngineDirMove::AlreadyMoved) => {}
            Err(err) => eprintln!("PearTube: could not move {} to {}: {err}", from.display(), to.display()),
        }
        if name == "node" {
            engine = moved;
        } else if let Err(err) = moved {
            failed = Some(err);
        }
    }
    match failed {
        Some(err) if engine.is_ok() => Err(err),
        _ => engine,
    }
}

/// Moves the folder `old` to `new` once, crash-safe.
///
/// `new` only ever appears through an atomic rename, of `old` itself on one volume or
/// of a complete, synced and verified copy in a sibling staging folder across volumes.
/// A crash mid-copy leaves `old` intact and a staging folder the next run deletes.
/// A crash after the copy is in place leaves `MOVE_MARKER` in `new`, and the next run
/// finishes deleting `old`. If both folders exist without the marker, neither is touched.
fn move_folder(
    old: &Path,
    new: &Path,
    rename: &dyn Fn(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<EngineDirMove> {
    if old == new {
        return Ok(EngineDirMove::Same);
    }
    let marker = new.join(MOVE_MARKER);
    if new.exists() {
        if !marker.exists() {
            return Ok(if old.exists() { EngineDirMove::BothExist } else { EngineDirMove::AlreadyMoved });
        }
        if old.exists() {
            std::fs::remove_dir_all(old)?;
        }
        std::fs::remove_file(&marker)?;
        sync_dir(new)?;
        return Ok(EngineDirMove::FinishedCopy);
    }
    if !old.exists() {
        return Ok(EngineDirMove::Fresh);
    }
    let parent = new
        .parent()
        .ok_or_else(|| std::io::Error::other(format!("{} has no parent folder", new.display())))?;
    std::fs::create_dir_all(parent)?;
    let mut staging_name = std::ffi::OsString::from(".");
    staging_name.push(new.file_name().unwrap_or_default());
    staging_name.push("-moving");
    let staging = parent.join(staging_name);
    if staging.exists() {
        std::fs::remove_dir_all(&staging)?;
    }
    match rename(old, new) {
        Ok(()) => {
            sync_dir(parent)?;
            return Ok(EngineDirMove::Renamed);
        }
        Err(err) if err.kind() == std::io::ErrorKind::CrossesDevices => {}
        Err(err) => return Err(err),
    }
    if let Err(err) = copy_tree(old, &staging).and_then(|()| verify_tree(old, &staging)) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(err);
    }
    std::fs::File::create(staging.join(MOVE_MARKER))?.sync_all()?;
    sync_dir(&staging)?;
    rename(&staging, new)?;
    sync_dir(parent)?;
    std::fs::remove_dir_all(old)?;
    std::fs::remove_file(&marker)?;
    sync_dir(new)?;
    Ok(EngineDirMove::Copied)
}

fn sync_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::File::open(dir)?.sync_all()
}

/// Stage each directory privately from creation, then restore its exact mode
/// after copying its children. The process umask must not change the final mode.
fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    let permissions = std::fs::metadata(from)?.permissions();
    std::fs::DirBuilder::new().mode(permissions.mode() & 0o700).create(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_symlink() {
            std::os::unix::fs::symlink(std::fs::read_link(entry.path())?, &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &target)?;
            std::fs::File::open(&target)?.sync_all()?;
        } else {
            return Err(std::io::Error::other(format!("cannot copy {}", entry.path().display())));
        }
    }
    std::fs::set_permissions(to, permissions)?;
    sync_dir(to)
}

/// Verify directory modes as well as file contents before publishing the copy.
fn verify_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    if std::fs::metadata(from)?.permissions() != std::fs::metadata(to)?.permissions() {
        return Err(std::io::Error::other(format!("directory permissions differ for {}", from.display())));
    }
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let source = entry.path();
        let target = to.join(entry.file_name());
        let same = if kind.is_dir() {
            verify_tree(&source, &target)?;
            true
        } else if kind.is_symlink() {
            std::fs::read_link(&source)? == std::fs::read_link(&target)?
        } else {
            same_bytes(&source, &target)?
        };
        if !same {
            return Err(std::io::Error::other(format!("copy of {} differs", source.display())));
        }
    }
    Ok(())
}

fn same_bytes(a: &Path, b: &Path) -> std::io::Result<bool> {
    let (mut a, mut b) = (std::fs::File::open(a)?, std::fs::File::open(b)?);
    if a.metadata()?.len() != b.metadata()?.len() {
        return Ok(false);
    }
    let (mut buf_a, mut buf_b) = (vec![0u8; 1 << 20], vec![0u8; 1 << 20]);
    loop {
        let n = std::io::Read::read(&mut a, &mut buf_a)?;
        if n == 0 {
            return Ok(true);
        }
        std::io::Read::read_exact(&mut b, &mut buf_b[..n])?;
        if buf_a[..n] != buf_b[..n] {
            return Ok(false);
        }
    }
}

/// Returns `true` when persisted account storage (`node/identity.json` or `node/vault.enc`) exists. While the library
/// moves, either place counts.
pub fn has_linked_account_storage() -> bool {
    let has = |dir: &Path| dir.join("identity.json").is_file() || dir.join("vault.enc").is_file();
    if library_moving() {
        has(&node_storage_dir()) || has(&legacy_node_storage_dir())
    } else {
        has(&storage().engine)
    }
}

/// Where the app keeps its settings, the engine's unpacked assets and the engine
/// folder: the same place the Dioxus app used, so an upgrade keeps them.
/// PEARTUBE_STORAGE overrides this and CACHE_DIR.
pub static DATA_DIR: LazyLock<PathBuf> = LazyLock::new(|| app_dir(dirs::data_dir()));

/// `Caches/<app>`: only what can be regenerated, such as the OTA updater's store (update.rs). The engine, account and
/// casting folders lived here before they moved to DATA_DIR (`begin_library_move`); macOS documents Caches as "cached
/// data that can be regenerated as needed".
pub static CACHE_DIR: LazyLock<PathBuf> = LazyLock::new(|| app_dir(dirs::cache_dir()));

/// `<platform folder>/<app dir name>`, or PEARTUBE_STORAGE when set.
fn app_dir(platform: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = std::env::var_os("PEARTUBE_STORAGE") {
        return dir.into();
    }
    platform.expect("the home folder is known").join(app_dir_name())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_folder_lives_in_application_support_not_caches() {
        assert_eq!(node_storage_dir(), DATA_DIR.join("node"));
        assert!(!node_storage_dir().components().any(|c| c.as_os_str() == "Caches"));
    }

    /// Files relative to `<Caches or Application Support>/PearTube`.
    type Files = &'static [(&'static str, &'static [u8])];

    const VAULT: &[u8] = b"vault";
    /// Over one 1 MiB compare chunk, so a cross-volume copy is verified across chunks.
    const CORE: &[u8] = &[7; (1 << 20) + 17];
    /// A #769+ engine folder in Caches, and one already in Application Support.
    const NODE_OLD: Files = &[
        ("node/identity.json", b"{\"identity\":\"old\"}\n"),
        ("node/vault.enc", VAULT),
        ("node/corestore/cores/data", CORE),
    ];
    const NODE_NEW: Files = &[
        ("node/identity.json", b"{\"identity\":\"new\"}\n"),
        ("node/vault.enc", VAULT),
        ("node/corestore/cores/data", CORE),
    ];
    /// The layout before #769: one account folder per tracker, holding its identity and writer core.
    const TRACKERS: Files = &[
        ("trackers/default/identity.json", b"{\"identity\":\"pre-769\"}\n"),
        ("trackers/default/corestore/cores/writer", CORE),
        ("trackers/linked/vault.enc", VAULT),
    ];
    /// The casting identity: the receiver key pair's seed and paired senders.
    const CAST: Files = &[("cast/identity.json", b"{\"seed\":\"cast\"}\n"), ("cast/paired.json", b"[]")];

    #[test]
    fn engine_folder_moves_out_of_caches_once_and_keeps_identity() {
        #[derive(Clone, Copy)]
        enum Volume {
            Same,
            Other,
        }
        struct Case {
            name: &'static str,
            old: &'static [Files],
            new: &'static [Files],
            /// A copy interrupted part-way, from an earlier cross-volume run.
            partial_staging: bool,
            /// `new` holds a complete copy of `NODE_OLD` and the marker: the crash came before deleting `old`.
            copied_not_deleted: bool,
            volume: Volume,
            outcome: EngineDirMove,
            old_left: &'static [Files],
            new_left: &'static [Files],
        }
        type Layout = &'static [Files];
        let row = |name: &'static str,
                   old: Layout,
                   new: Layout,
                   volume: Volume,
                   outcome: EngineDirMove,
                   old_left: Layout,
                   new_left: Layout| Case {
            name,
            old,
            new,
            partial_staging: false,
            copied_not_deleted: false,
            volume,
            outcome,
            old_left,
            new_left,
        };
        use super::EngineDirMove::*;
        let cases = [
            row("only old", &[NODE_OLD], &[], Volume::Same, Renamed, &[], &[NODE_OLD]),
            row("only new", &[], &[NODE_NEW], Volume::Same, AlreadyMoved, &[], &[NODE_NEW]),
            row("both", &[NODE_OLD], &[NODE_NEW], Volume::Same, BothExist, &[NODE_OLD], &[NODE_NEW]),
            row("neither", &[], &[], Volume::Same, Fresh, &[], &[]),
            Case {
                copied_not_deleted: true,
                ..row("crash after copy before delete", &[NODE_OLD], &[], Volume::Other, FinishedCopy, &[], &[NODE_OLD])
            },
            Case { partial_staging: true, ..row("crash mid-copy", &[NODE_OLD], &[], Volume::Other, Copied, &[], &[NODE_OLD]) },
            row("different volume", &[NODE_OLD], &[], Volume::Other, Copied, &[], &[NODE_OLD]),
            row("pre-#769 trackers only", &[TRACKERS], &[], Volume::Same, Fresh, &[], &[TRACKERS]),
            row("pre-#769 trackers, other volume", &[TRACKERS], &[], Volume::Other, Fresh, &[], &[TRACKERS]),
            row("pre-#769 trackers beside node", &[NODE_OLD, TRACKERS], &[], Volume::Same, Renamed, &[], &[
                NODE_OLD, TRACKERS,
            ]),
            row("casting identity", &[NODE_OLD, CAST], &[], Volume::Same, Renamed, &[], &[NODE_OLD, CAST]),
            row("everything, other volume", &[NODE_OLD, TRACKERS, CAST], &[], Volume::Other, Copied, &[], &[
                NODE_OLD, TRACKERS, CAST,
            ]),
            row("casting identity on both sides", &[CAST], &[NODE_NEW, CAST], Volume::Same, AlreadyMoved, &[CAST], &[
                NODE_NEW, CAST,
            ]),
        ];
        let root = std::env::temp_dir().join(format!("peartube-engine-move-test-{}", std::process::id()));
        let old_root = root.join("Caches/PearTube");
        let new_root = root.join("Application Support/PearTube");
        let (old, new) = (old_root.join("node"), new_root.join("node"));
        let write = |at: &Path, layout: &[Files]| {
            for (path, bytes) in layout.iter().flat_map(|files| files.iter()) {
                let file = at.join(path);
                std::fs::create_dir_all(file.parent().expect("file has a folder")).expect("create folder");
                std::fs::write(&file, bytes).expect("write file");
            }
        };
        let check = |name: &str, side: &str, at: &Path, layout: &[Files]| {
            for (path, bytes) in layout.iter().flat_map(|files| files.iter()) {
                let found = std::fs::read(at.join(path)).ok();
                assert!(found.as_deref() == Some(*bytes), "{name}: {side} {path} is missing or differs");
            }
            for folder in ["node", "trackers", "cast"] {
                let expected = layout.iter().flat_map(|files| files.iter()).any(|(p, _)| p.starts_with(folder));
                assert_eq!(at.join(folder).exists(), expected, "{name}: {side} {folder}/");
                assert!(!at.join(folder).join(MOVE_MARKER).exists(), "{name}: {side} {folder}/ marker left behind");
                assert!(!at.join(format!(".{folder}-moving")).exists(), "{name}: {side} {folder} staging left");
            }
        };
        for case in cases {
            let _ = std::fs::remove_dir_all(&root);
            write(&old_root, case.old);
            write(&new_root, case.new);
            if case.partial_staging {
                let staging = new_root.join(".node-moving");
                std::fs::create_dir_all(&staging).expect("create staging");
                std::fs::write(staging.join("identity.json"), b"{\"iden").expect("write partial");
            }
            if case.copied_not_deleted {
                write(&new_root, &[NODE_OLD]);
                std::fs::write(new.join(MOVE_MARKER), b"").expect("write marker");
            }
            let rename = |from: &Path, to: &Path| match case.volume {
                Volume::Other if from.starts_with(&old_root) => Err(std::io::Error::from(std::io::ErrorKind::CrossesDevices)),
                _ => std::fs::rename(from, to),
            };
            let outcome = move_engine_dir(&old, &new, &rename).expect(case.name);
            assert_eq!(outcome, case.outcome, "{}", case.name);
            check(case.name, "Caches", &old_root, case.old_left);
            check(case.name, "Application Support", &new_root, case.new_left);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cross_volume_copy_preserves_private_and_shared_directory_modes() -> std::io::Result<()> {
        use std::cell::Cell;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("peartube-copy-modes-{}", std::process::id()));
        let old = root.join("Caches/cast");
        let new = root.join("Support/cast");
        let dirs = [("", 0o700), ("shared", 0o755), ("shared/private", 0o700), ("group", 0o750)];
        fs::create_dir(&root)?;
        for (path, mode) in dirs {
            let dir = old.join(path);
            fs::create_dir_all(&dir)?;
            fs::set_permissions(&dir, fs::Permissions::from_mode(mode))?;
        }
        let file = "shared/private/receiver.json";
        fs::write(old.join(file), b"synthetic")?;
        fs::set_permissions(old.join(file), fs::Permissions::from_mode(0o600))?;

        let modes = |base: &Path| dirs.map(|(path, _)| {
            fs::metadata(base.join(path)).expect("copied directory").permissions().mode() & 0o777
        });
        let staged = Cell::new(None);
        let outcome = move_folder(&old, &new, &|from, to| {
            if from == old {
                return Err(std::io::ErrorKind::CrossesDevices.into());
            }
            staged.set(Some(modes(from)));
            fs::rename(from, to)
        })?;
        let installed = modes(&new);
        let file_mode = fs::metadata(new.join(file))?.permissions().mode() & 0o777;
        fs::remove_dir_all(&root)?;
        let expected = dirs.map(|(_, mode)| mode);
        assert_eq!(outcome, EngineDirMove::Copied);
        assert_eq!(staged.get(), Some(expected), "before staging is published");
        assert_eq!(installed, expected, "after migration");
        assert_eq!(file_mode, 0o600);
        Ok(())
    }

    #[test]
    fn engine_opens_where_the_account_is_after_a_move_attempt() {
        // (old node, new node, old trackers, new trackers) → opens the old engine folder
        let cases = [
            ("nothing anywhere", [false, false, false, false], false),
            ("moved", [false, true, false, false], false),
            ("node move failed", [true, false, false, false], true),
            ("both nodes", [true, true, false, false], false),
            ("pre-#769 trackers moved", [false, false, false, true], false),
            ("pre-#769 trackers move failed", [false, false, true, false], true),
            ("node moved, old trackers left", [false, true, true, false], false),
        ];
        let root = std::env::temp_dir().join(format!("peartube-engine-pick-test-{}", std::process::id()));
        let (old, new) = (root.join("Caches/PearTube/node"), root.join("Application Support/PearTube/node"));
        for (name, present, opens_old) in cases {
            let _ = std::fs::remove_dir_all(&root);
            let dirs = [old.clone(), new.clone(), root.join("Caches/PearTube/trackers"), root.join("Application Support/PearTube/trackers")];
            for (dir, here) in dirs.iter().zip(present) {
                if here {
                    std::fs::create_dir_all(dir).expect("create folder");
                }
            }
            let expected = if opens_old { &old } else { &new };
            assert_eq!(&pick_engine_dir(&old, &new), expected, "{name}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Every startup and link entry point gets the engine through `launch()` (the Mac app's `follow`, the receiver's
    /// `run_worker_loop`) or, for links, a `LINKS` turn taken on arrival and then `worker()`. A fake async engine
    /// answers "Not started" before its start like `worklet/worker.js`, and each call waits until the row releases it,
    /// so a row can make an earlier link slow and a later one fast. Asserts that the start comes first, links finish
    /// in arrival order, the newest link is what the app shows, and the app stays busy ("Opening…") while the queue
    /// holds any link, waiting or running.
    #[test]
    fn launch_links_run_after_the_engine_starts_and_the_newest_lands_last() {
        use futures_util::task::LocalSpawnExt;
        use std::{
            cell::{Cell, RefCell},
            rc::Rc,
        };
        #[derive(Clone, Copy)]
        enum Caller {
            /// The Mac app: `follow` takes the launch turn and starts the engine.
            Follow,
            /// The receiver: `run_worker_loop` takes the launch turn, starts the node, then the receiver.
            ReceiverBoot,
            /// A link: `open_uri_or_key` / `open_global_uri` joins `LINKS`, awaits `worker()`, then opens it.
            Link(&'static str),
        }
        #[derive(Default)]
        struct Engine {
            started: Cell<bool>,
            log: RefCell<Vec<String>>,
            shown: Cell<Option<&'static str>>,
            delays: RefCell<HashMap<String, Rc<Gate>>>,
        }
        impl Engine {
            /// The delay of one call: it returns once the row releases it.
            fn delay(&self, call: &str) -> Rc<Gate> {
                self.delays.borrow_mut().entry(call.to_string()).or_insert_with(|| Rc::new(Gate::new())).clone()
            }
            async fn start(&self, ok: bool) {
                self.delay("start").opened().await;
                self.started.set(ok);
                self.log.borrow_mut().push(if ok { "start" } else { "start failed" }.to_string());
            }
            async fn open_uri(&self, link: &'static str) {
                self.delay(&format!("open {link}")).opened().await;
                if self.started.get() {
                    self.log.borrow_mut().push(format!("open {link}"));
                    self.shown.set(Some(link));
                } else {
                    self.log.borrow_mut().push(format!("open {link}: Not started"));
                }
            }
        }
        use Caller::*;
        /// (name, callers, start ok, the order the row releases calls, the engine's log, what shows, whether the app
        /// is busy after each release)
        type Row = (
            &'static str,
            &'static [Caller],
            bool,
            &'static [&'static str],
            &'static [&'static str],
            Option<&'static str>,
            &'static [bool],
        );
        let cases: [Row; 10] = [
            ("Mac: link before startup", &[Link("A"), Follow], true, &["start", "open A"], &["start", "open A"], Some("A"), &[true, false]),
            ("Mac: link after startup", &[Follow, Link("A")], true, &["start", "open A"], &["start", "open A"], Some("A"), &[true, false]),
            ("Mac: two links keep their order", &[Follow, Link("A"), Link("B")], true, &["start", "open A", "open B"], &[
                "start", "open A", "open B",
            ], Some("B"), &[true, true, false]),
            ("receiver: pairing link before boot", &[Link("A"), ReceiverBoot], true, &["start", "open A"], &[
                "start",
                "receiver_start",
                "open A",
            ], Some("A"), &[true, false]),
            ("receiver: link after boot", &[ReceiverBoot, Link("A")], true, &["start", "open A"], &[
                "start",
                "receiver_start",
                "open A",
            ], Some("A"), &[true, false]),
            ("Mac: a failed start still lets the link through", &[Follow, Link("A")], false, &["start", "open A"], &[
                "start failed",
                "open A: Not started",
            ], None, &[true, false]),
            ("Mac: link A slow, link B fast", &[Follow, Link("A"), Link("B")], true, &["start", "open B", "open A"], &[
                "start", "open A", "open B",
            ], Some("B"), &[true, true, false]),
            ("Mac: A slow, B fast, both before startup", &[Link("A"), Link("B"), Follow], true, &[
                "start", "open B", "open A",
            ], &["start", "open A", "open B"], Some("B"), &[true, true, false]),
            ("receiver: link A slow, link B fast", &[ReceiverBoot, Link("A"), Link("B")], true, &[
                "start", "open B", "open A",
            ], &["start", "receiver_start", "open A", "open B"], Some("B"), &[true, true, false]),
            ("receiver: A slow, B waiting: busy after A, idle only after B", &[ReceiverBoot, Link("A"), Link("B")], true, &[
                "start", "open A", "open B",
            ], &["start", "receiver_start", "open A", "open B"], Some("B"), &[true, true, false]),
        ];
        let mut failures = Vec::new();
        for (name, callers, start_ok, releases, expected, shown, busy) in cases {
            let launcher = Rc::new(Launcher::new());
            // `join` takes the app's static queue; each row gets its own.
            let links: &'static LinkQueue = Box::leak(Box::new(LinkQueue::new()));
            let engine = Rc::new(Engine::default());
            let mut pool = futures_executor::LocalPool::new();
            let spawner = pool.spawner();
            for caller in callers.iter().copied() {
                let (launcher, engine) = (launcher.clone(), engine.clone());
                let spawned = match caller {
                    Follow | ReceiverBoot => spawner.spawn_local(async move {
                        let turn = launcher.launch().await;
                        engine.start(start_ok).await;
                        if let ReceiverBoot = caller {
                            engine.log.borrow_mut().push("receiver_start".to_string());
                        }
                        drop(turn);
                    }),
                    Link(link) => {
                        let turn = links.join();
                        spawner.spawn_local(async move {
                            let _turn = turn.await;
                            launcher.ready().await;
                            engine.open_uri(link).await;
                        })
                    }
                };
                assert!(spawned.is_ok(), "{name}: spawn");
            }
            let linked = callers.iter().any(|caller| matches!(caller, Link(_)));
            pool.run_until_stalled();
            if !engine.log.borrow().is_empty() {
                failures.push(format!("{name}: ran while the move was held: {:?}", engine.log.borrow()));
            }
            launcher.moved.open();
            pool.run_until_stalled();
            if !engine.log.borrow().is_empty() {
                failures.push(format!("{name}: ran before the start returned: {:?}", engine.log.borrow()));
            }
            if links.busy() != linked {
                failures.push(format!("{name}: busy {} with links queued: {linked}", links.busy()));
            }
            let mut busy_after = Vec::new();
            for call in releases {
                engine.delay(call).open();
                pool.run_until_stalled();
                busy_after.push(links.busy());
            }
            if busy_after != busy {
                failures.push(format!("{name}: busy after each release {busy_after:?}, want {busy:?}"));
            }
            if *engine.log.borrow() != expected.to_vec() || engine.shown.get() != shown {
                failures.push(format!(
                    "{name}: finished {:?} showing {:?}, want {expected:?} showing {shown:?}",
                    engine.log.borrow(),
                    engine.shown.get()
                ));
            }
        }
        assert_eq!(failures, Vec::<String>::new(), "the start comes first, links finish in order, the newest shows, busy until the last link is done");
    }

    #[test]
    fn pair_invites_wait_for_approval_and_account_switch_or_error() {
        use futures_util::task::LocalSpawnExt;
        use std::{cell::RefCell, rc::Rc};

        static QUEUE: LinkQueue = LinkQueue::new();
        for approved in [true, false] {
            let mut pool = futures_executor::LocalPool::new();
            let spawner = pool.spawner();
            let calls = Rc::new(RefCell::new(Vec::new()));
            let approval = Rc::new(Gate::new());
            let switched = Rc::new(Gate::new());
            let open = |uri: &'static str| {
                let turn = QUEUE.join();
                let (calls, approval, switched) = (calls.clone(), approval.clone(), switched.clone());
                let tasks = spawner.clone();
                spawner.spawn_local(async move {
                    let turn = turn.await;
                    tasks.spawn_local(join_pair_invite(
                        Some(turn),
                        uri.into(),
                        "Mac".into(),
                        async move |params| {
                            assert_eq!(params["applyNow"], false);
                            calls.borrow_mut().push(params["uri"].as_str().unwrap().to_owned());
                            approval.opened().await;
                            if !approved {
                                return Err("denied".into());
                            }
                            Ok(PairJoinResult { paired: true, mnemonic: "test".into(), ..Default::default() })
                        },
                        move |result| match result {
                            Ok(_) => Some(async move { switched.opened().await }),
                            Err(err) => {
                                assert_eq!(err, "denied");
                                None
                            }
                        },
                    )).expect("spawn pairing");
                }).expect("open invite");
            };

            open("peartube://pair/a");
            pool.run_until_stalled();
            open("peartube://pair/b");
            pool.run_until_stalled();
            assert_eq!(*calls.borrow(), ["peartube://pair/a"], "A is awaiting approval");
            assert!(QUEUE.busy());
            approval.open();
            pool.run_until_stalled();
            if approved {
                assert_eq!(*calls.borrow(), ["peartube://pair/a"], "A is switching accounts");
                switched.open();
                pool.run_until_stalled();
            }
            assert_eq!(*calls.borrow(), ["peartube://pair/a", "peartube://pair/b"]);
            assert!(!QUEUE.busy());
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
