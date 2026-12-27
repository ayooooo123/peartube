//! Streaming Providers & Indexers settings card (`GET/PUT /v1/external/config`
//! and `POST /v1/external/test`).

#![forbid(unsafe_code)]

use std::rc::Rc;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::{Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::api::{ApiClient, run_blocking};
use crate::app::{PearTube, Screen};
use crate::external_api::{
    AccountCopySwitch, DEBRID_PROVIDERS, DebridProviderView, ExternalCapabilities,
    ExternalConfig, INDEXER_TYPES, IndexerView, MAX_RESOLUTIONS, ReadEnd, RelayAddressDraft,
    USENET_BRIDGE_TYPES, UsenetServerView, debrid_label, indexer_label,
};
use crate::list::format_bytes;
use crate::settings_screen::{SettingsForm, card_section, inline_error};
use crate::theme::{ACCENT, BG, BRAND_HOVER, DIM, WARN, divider};

const KEEP_SECRET: &str = "__KEEP__";
/// How often the open settings screen reads the account copy state: the relay or another device can change it.
const ACCOUNT_COPY_POLL: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Clone, Copy, PartialEq, Eq)]
enum ClearField {
    None,
    Debrid,
    Indexer,
    UsenetServer,
    UsenetBridgeKey,
    HomeRelayToken,
}

pub struct ExternalSettingsState {
    window: AnyWindowHandle,
    pub config: Option<ExternalConfig>,
    /// The owner that `config` came from (see `AccountCopyRequest::owner`).
    owner: u64,
    /// The config before an engine restart, until the next one comes. It tells unsaved text from saved text.
    withdrawn: Option<ExternalConfig>,
    pub loading: bool,
    pub busy: bool,
    pub notice: Option<SharedString>,
    pub error: Option<SharedString>,
    // Debrid add inputs
    pub debrid_type: String,
    pub debrid_name: Entity<InputState>,
    pub debrid_key: Entity<InputState>,
    pub debrid_base_url: Entity<InputState>,
    // Indexer add inputs
    pub indexer_type: String,
    pub indexer_name: Entity<InputState>,
    pub indexer_url: Entity<InputState>,
    pub indexer_key: Entity<InputState>,
    // Usenet NNTP + HTTP bridge
    pub usenet_host: Entity<InputState>,
    pub usenet_port: Entity<InputState>,
    pub usenet_user: Entity<InputState>,
    pub usenet_pass: Entity<InputState>,
    pub usenet_tls: bool,
    pub bridge_enabled: bool,
    pub bridge_type: String,
    pub bridge_url: Entity<InputState>,
    pub bridge_key: Entity<InputState>,
    // Embedded BitTorrent engine
    pub torrent_enabled: bool,
    pub torrent_url: Entity<InputState>,
    pub torrent_cache_mb: Entity<InputState>,
    pub torrent_max_conns: Entity<InputState>,
    pub torrent_seeding_enabled: bool,
    pub torrent_max_upload_kbps: Entity<InputState>,
    pub torrent_seed_ratio: Entity<InputState>,
    pub torrent_dht_enabled: bool,
    // R2 P2P Magnet Index
    pub share_magnet_index: bool,
    // Home Relay handoff
    pub home_relay_enabled: bool,
    pub home_relay_url: Entity<InputState>,
    home_relay_draft: RelayAddressDraft,
    pub home_relay_token: Entity<InputState>,
    account_copy_poll: Option<Task<()>>,
    // Ranking & privacy
    pub max_resolution: String,
    pub prefer_cached: bool,
    pub prefer_hdr: bool,
    pub exclude_cam: bool,
    pub allow_clearnet: bool,
}

impl ExternalSettingsState {
    pub fn new(window: &mut Window, cx: &mut Context<PearTube>) -> Self {
        Self {
            window: window.window_handle(),
            config: None,
            owner: 0,
            withdrawn: None,
            loading: false,
            busy: false,
            notice: None,
            error: None,
            debrid_type: "realdebrid".into(),
            debrid_name: cx.new(|cx| InputState::new(window, cx).placeholder("Label (optional)")),
            debrid_key: cx.new(|cx| InputState::new(window, cx).placeholder("API key / token")),
            debrid_base_url: cx.new(|cx| InputState::new(window, cx).placeholder("Custom base URL (optional, e.g. Torrin)")),
            indexer_type: "stremio".into(),
            indexer_name: cx.new(|cx| InputState::new(window, cx).placeholder("Label (e.g. Torrentio, Prowlarr)")),
            indexer_url: cx.new(|cx| InputState::new(window, cx).placeholder("https://… (Stremio manifest/base, Torznab, Zilean)")),
            indexer_key: cx.new(|cx| InputState::new(window, cx).placeholder("API key (if required)")),
            usenet_host: cx.new(|cx| InputState::new(window, cx).placeholder("news.provider.example")),
            usenet_port: cx.new(|cx| InputState::new(window, cx).placeholder("563").default_value("563")),
            usenet_user: cx.new(|cx| InputState::new(window, cx).placeholder("Username")),
            usenet_pass: cx.new(|cx| InputState::new(window, cx).placeholder("Password")),
            usenet_tls: true,
            bridge_enabled: false,
            bridge_type: "nzbdav".into(),
            bridge_url: cx.new(|cx| InputState::new(window, cx).placeholder("http://127.0.0.1:8080 (NZBDav / AltMount / SABnzbd)")),
            bridge_key: cx.new(|cx| InputState::new(window, cx).placeholder("Bridge API key (leave blank to keep)")),
            torrent_enabled: true,
            torrent_url: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("Optional external HTTP engine URL (leave blank for built-in)")
            }),
            torrent_cache_mb: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("2048 (64–32768 MB)")
                    .default_value("2048")
            }),
            torrent_max_conns: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("64 (8–256)")
                    .default_value("64")
            }),
            torrent_seeding_enabled: false,
            torrent_max_upload_kbps: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("0 (unlimited)")
                    .default_value("0")
            }),
            torrent_seed_ratio: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("1.0 (0 = unlimited)")
                    .default_value("1.0")
            }),
            torrent_dht_enabled: true,
            share_magnet_index: true,
            home_relay_enabled: false,
            account_copy_poll: None,
            home_relay_url: cx.new(|cx| InputState::new(window, cx).placeholder("http://home-relay.local:8174")),
            home_relay_draft: RelayAddressDraft::default(),
            home_relay_token: cx.new(|cx| InputState::new(window, cx).placeholder("Relay owner bearer token (leave blank to keep)")),
            max_resolution: "2160p".into(),
            prefer_cached: true,
            prefer_hdr: true,
            exclude_cam: true,
            allow_clearnet: false,
        }
    }

    pub fn sync_from_config(&mut self, cfg: ExternalConfig, window: &mut Window, cx: &mut Context<PearTube>) {
        self.bridge_enabled = cfg.usenet.bridge.enabled;
        if !cfg.usenet.bridge.bridge_type.is_empty() {
            self.bridge_type = cfg.usenet.bridge.bridge_type.clone();
        }
        let old = self.withdrawn.take();
        let old_url = old.as_ref().map(|c| c.usenet.bridge.url.as_str());
        fill_untouched(&self.bridge_url, old_url, &cfg.usenet.bridge.url, window, cx);

        self.sync_torrent_fields(old.as_ref(), &cfg, window, cx);
        self.share_magnet_index = cfg.share_magnet_index;

        self.home_relay_enabled = cfg.home_relay.enabled;
        self.follow_relay_url(&cfg.home_relay.url, window, cx);

        if !cfg.ranking.max_resolution.is_empty() {
            self.max_resolution = cfg.ranking.max_resolution.clone();
        }
        self.prefer_cached = cfg.ranking.prefer_cached;
        self.prefer_hdr = cfg.ranking.prefer_hdr;
        self.exclude_cam = cfg.ranking.exclude_cam;
        self.allow_clearnet = cfg.allow_external_over_clearnet;
        self.config = Some(cfg);
    }

    fn sync_torrent_fields(
        &mut self,
        old: Option<&ExternalConfig>,
        cfg: &ExternalConfig,
        window: &mut Window,
        cx: &mut Context<PearTube>,
    ) {
        self.torrent_enabled = cfg.torrent.enabled;
        self.torrent_seeding_enabled = cfg.torrent.seeding_enabled;
        self.torrent_dht_enabled = cfg.torrent.dht_enabled;
        let texts = |c: &ExternalConfig| {
            [
                c.torrent.engine_url.clone(),
                c.torrent.cache_max_mb.to_string(),
                c.torrent.max_connections.to_string(),
                c.torrent.max_upload_kbps.to_string(),
                format_seed_ratio(c.torrent.seed_ratio_limit),
            ]
        };
        let fields = [
            &self.torrent_url,
            &self.torrent_cache_mb,
            &self.torrent_max_conns,
            &self.torrent_max_upload_kbps,
            &self.torrent_seed_ratio,
        ];
        let old = old.map(texts);
        for (i, (field, new)) in fields.into_iter().zip(texts(cfg)).enumerate() {
            fill_untouched(field, old.as_ref().map(|o| o[i].as_str()), &new, window, cx);
        }
    }

    fn follow_relay_url(&mut self, saved: &str, window: &mut Window, cx: &mut Context<PearTube>) {
        let text = self.home_relay_draft.follow(&self.home_relay_url.read(cx).value(), saved);
        if let Some(text) = text {
            self.home_relay_url.update(cx, |inp, cx| inp.set_value(text, window, cx));
        }
    }

    fn account_copy_switch(&self, cx: &App) -> Option<AccountCopySwitch> {
        self.config.as_ref()?.home_relay.account_copy_switch(&self.home_relay_url.read(cx).value())
    }

    /// Without a config the screen tries again, so that a failed first read does not leave it empty.
    fn wants_reads(&self) -> bool {
        self.config.as_ref().is_none_or(|c| c.home_relay.account_copy_polls())
    }

    fn clear_after_save(&mut self, clear: ClearField, window: &mut Window, cx: &mut Context<PearTube>) {
        match clear {
            ClearField::None => {}
            ClearField::Debrid => {
                self.debrid_name.update(cx, |i, cx| i.set_value("", window, cx));
                self.debrid_key.update(cx, |i, cx| i.set_value("", window, cx));
                self.debrid_base_url.update(cx, |i, cx| i.set_value("", window, cx));
            }
            ClearField::Indexer => {
                self.indexer_name.update(cx, |i, cx| i.set_value("", window, cx));
                self.indexer_url.update(cx, |i, cx| i.set_value("", window, cx));
                self.indexer_key.update(cx, |i, cx| i.set_value("", window, cx));
            }
            ClearField::UsenetServer => {
                self.usenet_host.update(cx, |i, cx| i.set_value("", window, cx));
                self.usenet_user.update(cx, |i, cx| i.set_value("", window, cx));
                self.usenet_pass.update(cx, |i, cx| i.set_value("", window, cx));
            }
            ClearField::UsenetBridgeKey => {
                self.bridge_key.update(cx, |i, cx| i.set_value("", window, cx));
            }
            ClearField::HomeRelayToken => {
                self.home_relay_token.update(cx, |i, cx| i.set_value("", window, cx));
            }
        }
    }
}

/// Puts `new` in the field, unless `old` is known and the text differs from it: then the person typed it.
fn fill_untouched(
    field: &Entity<InputState>,
    old: Option<&str>,
    new: &str,
    window: &mut Window,
    cx: &mut Context<PearTube>,
) {
    if old.is_none_or(|old| *field.read(cx).value() == *old) {
        field.update(cx, |inp, cx| inp.set_value(new.to_owned(), window, cx));
    }
}

fn serialize_debrid_item(d: &DebridProviderView) -> Value {
    json!({
        "id": d.id,
        "type": d.provider_type,
        "name": d.name,
        "enabled": d.enabled,
        "priority": d.priority,
        "apiKey": KEEP_SECRET,
        "baseUrl": d.base_url,
        "autoClearQueue": d.auto_clear_queue,
    })
}

fn serialize_indexer_item(ix: &IndexerView) -> Value {
    json!({
        "id": ix.id,
        "type": ix.indexer_type,
        "preset": ix.preset,
        "name": ix.name,
        "enabled": ix.enabled,
        "priority": ix.priority,
        "url": ix.url,
        "apiKey": KEEP_SECRET,
        "categories": ix.categories,
    })
}

fn serialize_usenet_server(s: &UsenetServerView) -> Value {
    json!({
        "id": s.id,
        "name": s.name,
        "enabled": s.enabled,
        "host": s.host,
        "port": s.port,
        "tls": s.tls,
        "username": s.username,
        "password": KEEP_SECRET,
        "connections": s.connections,
    })
}

fn subheading(title: &'static str) -> Div {
    div()
        .text_xs()
        .font_weight(FontWeight::BOLD)
        .text_color(rgb(DIM))
        .child(title)
}

fn format_seed_ratio(ratio: f64) -> String {
    if !ratio.is_finite() || ratio < 0.0 {
        return "1.0".into();
    }
    if (ratio.fract()).abs() < 1e-6 {
        format!("{ratio:.1}")
    } else {
        format!("{ratio:.2}")
    }
}

pub(crate) struct TorrentFormInputs<'a> {
    pub enabled: bool,
    pub engine_url: &'a str,
    pub cache_mb: &'a str,
    pub max_conns: &'a str,
    pub seeding_enabled: bool,
    pub max_upload_kbps: &'a str,
    pub seed_ratio: &'a str,
    pub dht_enabled: bool,
}

fn is_valid_http_url(url: &str) -> bool {
    if url.chars().any(char::is_whitespace) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"));
    rest.is_some_and(|r| !r.is_empty())
}

pub(crate) fn build_torrent_patch(
    inputs: &TorrentFormInputs<'_>,
    private_routing: bool,
) -> Result<Value, String> {
    let url = inputs.engine_url.trim();
    if !url.is_empty() && !is_valid_http_url(url) {
        return Err("External BitTorrent engine URL must be an http(s) URL without whitespace.".into());
    }
    let cache_mb = inputs
        .cache_mb
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|&v| (64..=32_768).contains(&v))
        .ok_or_else(|| "Cache limit must be a whole number between 64 and 32768 MB.".to_string())?;
    let max_conns = inputs
        .max_conns
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|&v| (8..=256).contains(&v))
        .ok_or_else(|| "Max connections must be between 8 and 256.".to_string())?;
    let max_upload_kbps = inputs
        .max_upload_kbps
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|&v| v <= 1_000_000)
        .ok_or_else(|| "Max upload speed must be between 0 and 1000000 KB/s.".to_string())?;
    let seed_ratio = inputs
        .seed_ratio
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && (0.0..=100.0).contains(v))
        .map(|v| if v == 0.0 { 0.0 } else { v })
        .ok_or_else(|| "Seed ratio limit must be between 0.0 and 100.0.".to_string())?;

    let mut torrent = serde_json::Map::new();
    torrent.insert("enabled".into(), json!(inputs.enabled));
    torrent.insert("engineUrl".into(), json!(url));
    torrent.insert("cacheMaxMb".into(), json!(cache_mb));
    torrent.insert("maxConnections".into(), json!(max_conns));
    torrent.insert("seedingEnabled".into(), json!(inputs.seeding_enabled));
    torrent.insert("maxUploadKbps".into(), json!(max_upload_kbps));
    torrent.insert("seedRatioLimit".into(), json!(seed_ratio));
    if !private_routing {
        torrent.insert("dhtEnabled".into(), json!(inputs.dht_enabled));
    }
    Ok(Value::Object(
        [("torrent".to_string(), Value::Object(torrent))]
            .into_iter()
            .collect(),
    ))
}

pub(crate) fn format_torrent_status_line(
    cap: &ExternalCapabilities,
    private_routing: bool,
) -> String {
    let mode = cap.effective_torrent_mode();
    let mode_label = match mode {
        "embedded" => "Embedded BitTorrent ready",
        "http-engine" => "External HTTP BitTorrent engine",
        "disabled" => "BitTorrent disabled",
        _ => "Embedded BitTorrent",
    };
    let mut parts = vec![mode_label.to_string()];
    if cap.torrent.active_torrents > 0 {
        parts.push(format!("{} active", cap.torrent.active_torrents));
    }
    if cap.torrent.cache_max_bytes > 0 || cap.torrent.cache_bytes > 0 {
        parts.push(format!(
            "Cache {} / {}",
            format_bytes(cap.torrent.cache_bytes),
            format_bytes(cap.torrent.cache_max_bytes)
        ));
    }
    if cap.torrent.seeding_enabled {
        parts.push("Seeding on".into());
    }
    if private_routing {
        parts.push("DHT & LSD paused (Private Routing)".into());
    }
    parts.join(" · ")
}

/// Reads the config until a reply shows, a newer read has it covered, a read fails, or the owner changes: that starts
/// a load of its own. `load` is for the whole screen; the other reads only bring the relay up to date.
async fn read_external_config(this: &WeakEntity<PearTube>, load: bool, cx: &mut AsyncWindowContext) {
    let Ok(owner) = this.update(cx, |this, _| this.account_copy.owner()) else { return };
    loop {
        let start = this.update(cx, |this, _| {
            let client = this.external_read_client();
            if client.is_none()
                && load
                && let Screen::Settings(form) = &mut this.screen
            {
                form.external.loading = false;
            }
            client.map(|client| (client, this.account_copy.start_read()))
        });
        let Ok(Some((client, read))) = start else { return };
        let outcome = run_blocking(move || client.external_get_config()).await.and_then(|res| res);
        let again = this.update_in(cx, |this, window, cx| {
            this.show_external_config(read, load, outcome, window, cx) && owner == this.account_copy.owner()
        });
        if !again.unwrap_or(false) {
            return;
        }
    }
}

impl PearTube {
    /// True when the reply was dropped and the reader has to read again.
    fn show_external_config(
        &mut self,
        read: u64,
        load: bool,
        outcome: Result<ExternalConfig, String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Screen::Settings(form) = &mut self.screen else { return false };
        let ext = &mut form.external;
        match self.account_copy.read_ended(read, outcome.is_ok(), load && ext.loading) {
            ReadEnd::Again => return true,
            ReadEnd::Stop => return false,
            ReadEnd::Show | ReadEnd::Failed => {}
        }
        match outcome {
            Ok(cfg) => {
                ext.owner = self.account_copy.owner();
                match &mut ext.config {
                    Some(shown) if !ext.loading => {
                        shown.home_relay = cfg.home_relay;
                        let saved = shown.home_relay.url.clone();
                        ext.follow_relay_url(&saved, window, cx);
                    }
                    // The first reply that shows fills the form and ends the load. A later one leaves the text alone.
                    shown => {
                        if shown.is_none() {
                            ext.error = None; // of a load that failed before
                        }
                        ext.loading = false;
                        ext.sync_from_config(cfg, window, cx);
                    }
                }
            }
            Err(err) if load => {
                ext.loading = false;
                ext.error = Some(err.into());
            }
            Err(_) => return false,
        }
        self.poll_account_copy(window, cx);
        cx.notify();
        false
    }

    /// `None` also while the account is replaced: the engine can answer for the new account before its start returns.
    /// Every send needs settings on screen, so without a read nothing is sent either.
    fn external_read_client(&self) -> Option<ApiClient> {
        if self.account_copy.replacing_account() { None } else { self.api_client() }
    }

    pub fn load_external_config(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.external_read_client().is_none() {
            if let Screen::Settings(form) = &mut self.screen {
                form.external.loading = false;
            }
            self.poll_account_copy(window, cx);
            return;
        }
        if let Screen::Settings(form) = &mut self.screen {
            form.external.loading = true;
            form.external.error = None;
        }
        cx.notify();
        cx.spawn_in(window, async move |this, cx| read_external_config(&this, true, cx).await).detach();
    }

    /// Call it before the engine restarts or, with `new_account`, opens another account. Give the result to
    /// `engine_change_ended` when the start returned, also with an error.
    pub(crate) fn engine_change_starts(&mut self, new_account: bool, cx: &mut Context<Self>) -> Option<Rc<()>> {
        let replacing = new_account.then(|| self.account_copy.replace_account());
        self.external_owner_changed(new_account, cx);
        replacing
    }

    pub(crate) fn engine_change_ended(&mut self, replacing: Option<Rc<()>>, cx: &mut Context<Self>) {
        let new_account = replacing.is_some();
        drop(replacing);
        self.external_owner_changed(new_account, cx);
    }

    fn external_owner_changed(&mut self, new_account: bool, cx: &mut Context<Self>) {
        self.account_copy.owner_changed();
        self.withdraw_external_settings(new_account, cx);
    }

    /// Takes the settings of the old owner off the screen at once and loads those of the new one. Unsaved text stays,
    /// except for a new account.
    fn withdraw_external_settings(&mut self, new_account: bool, cx: &mut Context<Self>) {
        let Screen::Settings(form) = &mut self.screen else { return };
        let ext = &mut form.external;
        if let Some(old) = ext.config.take() {
            ext.withdrawn = Some(old);
        }
        ext.account_copy_poll = None; // it may wait for a reply to the old owner
        ext.loading = true;
        ext.busy = false;
        ext.error = None;
        ext.notice = None;
        cx.notify();

        let (window, owner) = (ext.window, self.account_copy.owner());
        cx.spawn(async move |this, cx| {
            let _ = window.update(cx, |_, window, cx| {
                this.update(cx, |this, cx| {
                    if new_account && let Screen::Settings(form) = &mut this.screen {
                        form.external = ExternalSettingsState::new(window, cx);
                    }
                    if owner == this.account_copy.owner() {
                        this.load_external_config(window, cx);
                    }
                })
            });
        })
        .detach();
    }

    /// False when the settings on screen are not from the current owner. Nothing may be sent from them then; they
    /// load again.
    fn external_settings_current(&mut self, cx: &mut Context<Self>) -> bool {
        let Screen::Settings(form) = &self.screen else { return false };
        let ext = &form.external;
        if ext.config.is_some() && ext.owner == self.account_copy.owner() {
            return true;
        }
        if !ext.loading {
            self.withdraw_external_settings(false, cx);
        }
        false
    }

    fn apply_external_patch(
        &mut self,
        patch: Value,
        success_msg: &'static str,
        clear: ClearField,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            if let Screen::Settings(form) = &mut self.screen {
                form.external.error = Some("Local engine is still starting — wait a moment and try again.".into());
                cx.notify();
            }
            return;
        };
        if !self.external_settings_current(cx) {
            return;
        }
        if let Screen::Settings(form) = &mut self.screen {
            form.external.busy = true;
            form.external.error = None;
            form.external.notice = None;
        }
        cx.notify();
        let owner = self.account_copy.owner();
        let save = self.account_copy.start_save();
        let sent_url = patch["homeRelay"]["url"].as_str().map(str::to_owned);

        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.external_update_config(&patch)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                let end = this.account_copy.save_ended(save, outcome.is_ok());
                let mut load = false;
                // A reply to an earlier owner says nothing about this screen.
                if owner == this.account_copy.owner()
                    && let Screen::Settings(form) = &mut this.screen
                {
                    let ext = &mut form.external;
                    ext.busy = false;
                    match outcome {
                        Ok(cfg) => {
                            if let Some(sent) = sent_url {
                                ext.home_relay_draft.saved(&ext.home_relay_url.read(cx).value(), &sent);
                            }
                            ext.loading = end != ReadEnd::Show;
                            if !ext.loading {
                                ext.sync_from_config(cfg, window, cx);
                            }
                            ext.clear_after_save(clear, window, cx);
                            ext.notice = Some(success_msg.into());
                            ext.error = None;
                        }
                        Err(err) => {
                            ext.error = Some(err.into());
                            ext.notice = None;
                        }
                    }
                    load = ext.loading;
                    cx.notify();
                }
                if end == ReadEnd::Again {
                    cx.spawn_in(window, async move |this, cx| read_external_config(&this, load, cx).await).detach();
                }
                this.poll_account_copy(window, cx);
            });
        })
        .detach();
    }

    fn test_external_target(
        &mut self,
        kind: &'static str,
        id: Option<String>,
        cfg_override: Option<Value>,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            return;
        };
        if !self.external_settings_current(cx) {
            return;
        }
        let owner = self.account_copy.owner();
        if let Screen::Settings(form) = &mut self.screen {
            form.external.busy = true;
            form.external.error = None;
            form.external.notice = None;
        }
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_test(kind, id.as_deref(), cfg_override.as_ref())).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if owner == this.account_copy.owner()
                    && let Screen::Settings(form) = &mut this.screen
                {
                    form.external.busy = false;
                    match outcome {
                        Ok(reply) if reply.ok => {
                            let msg = if reply.detail.is_empty() {
                                "Connection succeeded.".to_string()
                            } else {
                                format!("Test passed: {}", reply.detail)
                            };
                            form.external.notice = Some(msg.into());
                            form.external.error = None;
                        }
                        Ok(reply) => {
                            let msg = if reply.detail.is_empty() {
                                "Connection test failed.".to_string()
                            } else {
                                reply.detail
                            };
                            form.external.error = Some(msg.into());
                        }
                        Err(err) => {
                            form.external.error = Some(err.into());
                        }
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn add_debrid_provider(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &mut self.screen else { return };
            let ext = &mut form.external;
            let key = ext.debrid_key.read(cx).value().trim().to_string();
            if key.is_empty() {
                ext.error = Some("Enter an API key for the Debrid provider.".into());
                cx.notify();
                return;
            }
            let ptype = ext.debrid_type.clone();
            let name = ext.debrid_name.read(cx).value().trim().to_string();
            let base_url = ext.debrid_base_url.read(cx).value().trim().to_string();
            let mut list: Vec<Value> = ext
                .config
                .as_ref()
                .map(|c| c.debrid.iter().map(serialize_debrid_item).collect())
                .unwrap_or_default();
            list.push(json!({
                "type": ptype,
                "name": if name.is_empty() { debrid_label(&ptype).to_string() } else { name },
                "enabled": true,
                "apiKey": key,
                "baseUrl": base_url,
            }));
            json!({ "debrid": list })
        };
        self.apply_external_patch(patch, "Debrid provider added.", ClearField::Debrid, window, cx);
    }

    fn remove_debrid_provider(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &self.screen else { return };
            let list: Vec<Value> = form
                .external
                .config
                .as_ref()
                .map(|c| c.debrid.iter().filter(|d| d.id != id).map(serialize_debrid_item).collect())
                .unwrap_or_default();
            json!({ "debrid": list })
        };
        self.apply_external_patch(patch, "Debrid provider removed.", ClearField::None, window, cx);
    }

    fn add_indexer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &mut self.screen else { return };
            let ext = &mut form.external;
            let itype = ext.indexer_type.clone();
            let url = ext.indexer_url.read(cx).value().trim().to_string();
            if url.is_empty() && itype != "nyaa" {
                ext.error = Some("Enter the indexer URL (e.g. https://…).".into());
                cx.notify();
                return;
            }
            let name = ext.indexer_name.read(cx).value().trim().to_string();
            let key = ext.indexer_key.read(cx).value().trim().to_string();
            let mut list: Vec<Value> = ext
                .config
                .as_ref()
                .map(|c| c.indexers.iter().map(serialize_indexer_item).collect())
                .unwrap_or_default();
            list.push(json!({
                "type": itype,
                "name": if name.is_empty() { indexer_label(&itype).to_string() } else { name },
                "enabled": true,
                "url": url,
                "apiKey": key,
            }));
            json!({ "indexers": list })
        };
        self.apply_external_patch(patch, "Indexer added.", ClearField::Indexer, window, cx);
    }

    fn remove_indexer(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &self.screen else { return };
            let list: Vec<Value> = form
                .external
                .config
                .as_ref()
                .map(|c| c.indexers.iter().filter(|i| i.id != id).map(serialize_indexer_item).collect())
                .unwrap_or_default();
            json!({ "indexers": list })
        };
        self.apply_external_patch(patch, "Indexer removed.", ClearField::None, window, cx);
    }

    fn add_usenet_server(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &mut self.screen else { return };
            let ext = &mut form.external;
            let host = ext.usenet_host.read(cx).value().trim().to_string();
            if host.is_empty() {
                ext.error = Some("Enter an NNTP server host.".into());
                cx.notify();
                return;
            }
            let default_port = if ext.usenet_tls { 563u16 } else { 119u16 };
            let port = ext.usenet_port.read(cx).value().trim().parse::<u16>().unwrap_or(default_port);
            let username = ext.usenet_user.read(cx).value().trim().to_string();
            let password = ext.usenet_pass.read(cx).value().to_string();
            let mut servers: Vec<Value> = ext
                .config
                .as_ref()
                .map(|c| c.usenet.servers.iter().map(serialize_usenet_server).collect())
                .unwrap_or_default();
            servers.push(json!({
                "name": host,
                "enabled": true,
                "host": host,
                "port": port,
                "tls": ext.usenet_tls,
                "username": username,
                "password": password,
                "connections": 4,
            }));
            json!({ "usenet": { "servers": servers } })
        };
        self.apply_external_patch(patch, "Usenet NNTP server added.", ClearField::UsenetServer, window, cx);
    }

    fn remove_usenet_server(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &self.screen else { return };
            let servers: Vec<Value> = form
                .external
                .config
                .as_ref()
                .map(|c| c.usenet.servers.iter().filter(|s| s.id != id).map(serialize_usenet_server).collect())
                .unwrap_or_default();
            json!({ "usenet": { "servers": servers } })
        };
        self.apply_external_patch(patch, "Usenet server removed.", ClearField::None, window, cx);
    }

    fn save_usenet_bridge(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &self.screen else { return };
            let ext = &form.external;
            let url = ext.bridge_url.read(cx).value().trim().to_string();
            let raw_key = ext.bridge_key.read(cx).value().trim().to_string();
            let key = if raw_key.is_empty() { KEEP_SECRET.to_string() } else { raw_key };
            json!({
                "usenet": {
                    "bridge": {
                        "enabled": ext.bridge_enabled,
                        "type": ext.bridge_type,
                        "url": url,
                        "apiKey": key,
                    }
                }
            })
        };
        self.apply_external_patch(patch, "Usenet bridge saved.", ClearField::UsenetBridgeKey, window, cx);
    }

    fn save_torrent_config(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let patch_res = {
            let Screen::Settings(form) = &mut self.screen else { return };
            let ext = &mut form.external;
            let engine_url = ext.torrent_url.read(cx).value().to_string();
            let cache_mb = ext.torrent_cache_mb.read(cx).value().to_string();
            let max_conns = ext.torrent_max_conns.read(cx).value().to_string();
            let max_upload = ext.torrent_max_upload_kbps.read(cx).value().to_string();
            let seed_ratio = ext.torrent_seed_ratio.read(cx).value().to_string();
            let inputs = TorrentFormInputs {
                enabled: ext.torrent_enabled,
                engine_url: &engine_url,
                cache_mb: &cache_mb,
                max_conns: &max_conns,
                seeding_enabled: ext.torrent_seeding_enabled,
                max_upload_kbps: &max_upload,
                seed_ratio: &seed_ratio,
                dht_enabled: ext.torrent_dht_enabled,
            };
            let private_routing = form.private_routing || self.settings.private_routing;
            build_torrent_patch(&inputs, private_routing)
        };
        match patch_res {
            Ok(patch) => {
                self.apply_external_patch(patch, "Embedded BitTorrent settings saved.", ClearField::None, window, cx);
            }
            Err(err) => {
                if let Screen::Settings(form) = &mut self.screen {
                    form.external.error = Some(err.into());
                    form.external.notice = None;
                }
                cx.notify();
            }
        }
    }

    fn save_share_magnet_index(&mut self, enabled: bool, window: &mut Window, cx: &mut Context<Self>) {
        let private_routing = match &self.screen {
            Screen::Settings(form) => form.private_routing || self.settings.private_routing,
            _ => self.settings.private_routing,
        };
        if private_routing {
            if let Screen::Settings(form) = &mut self.screen {
                form.external.error = Some(
                    "P2P magnet index sharing stays paused while Private Routing is active.".into(),
                );
            }
            cx.notify();
            return;
        }
        self.apply_external_patch(
            json!({ "shareMagnetIndex": enabled }),
            if enabled {
                "P2P magnet index sharing enabled."
            } else {
                "P2P magnet index sharing disabled."
            },
            ClearField::None,
            window,
            cx,
        );
    }

    fn save_home_relay_config(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &self.screen else { return };
            let ext = &form.external;
            let url = ext.home_relay_url.read(cx).value().trim().to_string();
            let raw_tok = ext.home_relay_token.read(cx).value().trim().to_string();
            let tok = if raw_tok.is_empty() { KEEP_SECRET.to_string() } else { raw_tok };
            json!({
                "homeRelay": {
                    "enabled": ext.home_relay_enabled,
                    "url": url,
                    "apiToken": tok,
                }
            })
        };
        self.account_copy.forget_error();
        self.apply_external_patch(patch, "Home Relay settings saved.", ClearField::HomeRelayToken, window, cx);
    }

    fn set_account_copy(&mut self, enabled: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else { return };
        if !self.external_settings_current(cx) {
            return;
        }
        let Screen::Settings(form) = &self.screen else { return };
        let ext = &form.external;
        let Some(cfg) = &ext.config else { return };
        if !self.account_copy.begin(ext.owner, &cfg.home_relay, &ext.home_relay_url.read(cx).value()) {
            return;
        }
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let outcome = run_blocking(move || client.external_account_copy(enabled)).await.and_then(|res| res);
            let _ = this.update(cx, |this, cx| {
                this.account_copy.answered(outcome);
                cx.notify();
            });
            read_external_config(&this, false, cx).await;
            let _ = this.update(cx, |this, cx| {
                this.account_copy.finish();
                cx.notify();
            });
        })
        .detach();
    }

    /// Reads the state again and again while the switch shows or no config came yet. Closing the screen drops the task.
    fn poll_account_copy(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Screen::Settings(form) = &mut self.screen else { return };
        if form.external.account_copy_poll.is_some() || !form.external.wants_reads() {
            return;
        }
        form.external.account_copy_poll = Some(cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(ACCOUNT_COPY_POLL).await;
                let wanted = this.update(cx, |this, _| {
                    let Screen::Settings(form) = &mut this.screen else { return false };
                    let wanted = form.external.wants_reads();
                    if !wanted {
                        form.external.account_copy_poll = None;
                    }
                    wanted
                });
                if !wanted.unwrap_or(false) {
                    return;
                }
                read_external_config(&this, false, cx).await;
            }
        }));
    }

    fn save_external_ranking(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let patch = {
            let Screen::Settings(form) = &self.screen else { return };
            let ext = &form.external;
            json!({
                "allowExternalOverClearnet": ext.allow_clearnet,
                "ranking": {
                    "maxResolution": ext.max_resolution,
                    "preferCached": ext.prefer_cached,
                    "preferHdr": ext.prefer_hdr,
                    "excludeCam": ext.exclude_cam,
                }
            })
        };
        self.apply_external_patch(patch, "Ranking & privacy preferences saved.", ClearField::None, window, cx);
    }

    // ---- Settings Card Renderer ----

    pub fn render_external_settings_card(&self, form: &SettingsForm, cx: &mut Context<Self>) -> Div {
        let ext = &form.external;
        let patch_strip = match &ext.config {
            Some(c) => {
                let cap = &c.capabilities;
                let node = |idx: &'static str, label: String, active: bool, led: u32| {
                    h_flex()
                        .items_center()
                        .gap_1p5()
                        .px_2p5()
                        .py_1()
                        .rounded(px(99.))
                        .bg(if active { hsla(0., 0., 1., 0.06) } else { rgb(BG).into() })
                        .border_1()
                        .border_color(if active { Hsla::from(rgb(led)).opacity(0.45) } else { transparent_black() })
                        .child(crate::theme::status_led(if active { led } else { DIM }))
                        .child(div().text_size(px(10.)).font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child(idx))
                        .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(if active { rgb(crate::theme::INK) } else { rgb(DIM) }).child(label))
                };
                h_flex()
                    .flex_wrap()
                    .gap_2()
                    .child(node("01", "Library & P2P".into(), true, ACCENT))
                    .child(node("02", if cap.p2p_magnet_index { "P2P Index On".into() } else { "P2P Index Off".into() }, cap.p2p_magnet_index, ACCENT))
                    .child(node("03", format!("{}D · {}I", cap.debrid_count, cap.indexer_count), cap.debrid_count > 0 || cap.indexer_count > 0, BRAND_HOVER))
                    .child(node(
                        "04",
                        if cap.is_torrent_available() { format!("BT {}", cap.effective_torrent_mode()) } else if cap.usenet_ready { "Usenet".into() } else { "Engines Off".into() },
                        cap.is_torrent_available() || cap.usenet_ready,
                        ACCENT,
                    ))
                    .into_any_element()
            }
            None if ext.loading => div().text_xs().text_color(rgb(DIM)).child("Loading external provider configuration…").into_any_element(),
            None => div().text_xs().text_color(rgb(DIM)).child("External provider settings load once the local engine is running.").into_any_element(),
        };

        card_section(
            "Streaming providers & indexers",
            "PearTube checks your library, P2P relays, and P2P magnet index first, then falls back to Embedded BitTorrent, Debrid, Indexers, or Usenet.",
            v_flex()
                .gap_4()
                .when_some(ext.error.clone(), |d, err| d.child(inline_error(err)))
                .when_some(ext.notice.clone(), |d, msg| {
                    d.child(div().text_xs().text_color(rgb(ACCENT)).child(msg))
                })
                .child(patch_strip)
                .child(self.render_debrid_section(ext, cx))
                .child(self.render_indexers_section(ext, cx))
                .child(self.render_usenet_section(ext, cx))
                .child(self.render_torrent_section(form, cx))
                .child(self.render_p2p_magnet_index_section(form, cx))
                .child(self.render_home_relay_section(ext, cx))
                .child(self.render_ranking_section(ext, cx)),
        )
    }

    fn render_debrid_section(&self, ext: &ExternalSettingsState, cx: &mut Context<Self>) -> Div {
        let list = ext.config.as_ref().map(|c| c.debrid.clone()).unwrap_or_default();
        let busy = ext.busy;

        v_flex()
            .gap_2()
            .pt_2()
            .border_t_1()
            .border_color(divider())
            .child(subheading("DEBRID PROVIDERS"))
            .children(list.into_iter().enumerate().map(|(i, d)| {
                let id_test = d.id.clone();
                let id_rm = d.id.clone();
                let meta = format!(
                    "{} · {}",
                    debrid_label(&d.provider_type),
                    if d.has_api_key { d.api_key_preview.clone() } else { "no key".into() }
                );
                h_flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px_3()
                    .py_2()
                    .rounded(px(10.))
                    .bg(rgb(BG))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(div().text_xs().font_weight(FontWeight::MEDIUM).truncate().child(d.name))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta)),
                    )
                    .child(
                        h_flex()
                            .gap_1()
                            .child(
                                Button::new(SharedString::from(format!("ext-debrid-test-{i}")))
                                    .ghost()
                                    .small()
                                    .disabled(busy)
                                    .label("Test")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.test_external_target("debrid", Some(id_test.clone()), None, cx);
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("ext-debrid-rm-{i}")))
                                    .ghost()
                                    .small()
                                    .disabled(busy)
                                    .label("Remove")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.remove_debrid_provider(id_rm.clone(), window, cx);
                                    })),
                            ),
                    )
            }))
            .child(
                h_flex().gap_1p5().flex_wrap().children(DEBRID_PROVIDERS.iter().map(|&(id, lbl)| {
                    let sel = ext.debrid_type == id;
                    let btn = Button::new(SharedString::from(format!("ext-debrid-type-{id}"))).small().label(lbl);
                    let btn = if sel { btn.primary() } else { btn.ghost() };
                    btn.on_click(cx.listener(move |this, _, _, cx| {
                        if let Screen::Settings(f) = &mut this.screen {
                            f.external.debrid_type = id.into();
                            cx.notify();
                        }
                    }))
                })),
            )
            .child(
                h_flex()
                    .gap_2()
                    .child(div().flex_1().child(Input::new(&ext.debrid_key).cleanable(true)))
                    .child(div().w(px(160.)).child(Input::new(&ext.debrid_name).cleanable(true)))
                    .child(
                        Button::new("ext-debrid-add")
                            .primary()
                            .small()
                            .disabled(busy)
                            .label("Add")
                            .on_click(cx.listener(|this, _, window, cx| this.add_debrid_provider(window, cx))),
                    ),
            )
            .when(ext.debrid_type == "torrin", |col| {
                col.child(Input::new(&ext.debrid_base_url).cleanable(true))
            })
    }

    fn render_indexers_section(&self, ext: &ExternalSettingsState, cx: &mut Context<Self>) -> Div {
        let list = ext.config.as_ref().map(|c| c.indexers.clone()).unwrap_or_default();
        let busy = ext.busy;

        v_flex()
            .gap_2()
            .pt_2()
            .border_t_1()
            .border_color(divider())
            .child(subheading("INDEXERS"))
            .children(list.into_iter().enumerate().map(|(i, ix)| {
                let id_test = ix.id.clone();
                let id_rm = ix.id.clone();
                let meta = if ix.has_api_key {
                    format!("{} · {} · key {}", indexer_label(&ix.indexer_type), ix.url, ix.api_key_preview)
                } else {
                    format!("{} · {}", indexer_label(&ix.indexer_type), ix.url)
                };
                h_flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px_3()
                    .py_2()
                    .rounded(px(10.))
                    .bg(rgb(BG))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(div().text_xs().font_weight(FontWeight::MEDIUM).truncate().child(ix.name))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta)),
                    )
                    .child(
                        h_flex()
                            .gap_1()
                            .child(
                                Button::new(SharedString::from(format!("ext-ix-test-{i}")))
                                    .ghost()
                                    .small()
                                    .disabled(busy)
                                    .label("Test")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.test_external_target("indexer", Some(id_test.clone()), None, cx);
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("ext-ix-rm-{i}")))
                                    .ghost()
                                    .small()
                                    .disabled(busy)
                                    .label("Remove")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.remove_indexer(id_rm.clone(), window, cx);
                                    })),
                            ),
                    )
            }))
            .child(
                h_flex().gap_1p5().flex_wrap().children(INDEXER_TYPES.iter().map(|&(id, lbl)| {
                    let sel = ext.indexer_type == id;
                    let btn = Button::new(SharedString::from(format!("ext-ix-type-{id}"))).small().label(lbl);
                    let btn = if sel { btn.primary() } else { btn.ghost() };
                    btn.on_click(cx.listener(move |this, _, _, cx| {
                        if let Screen::Settings(f) = &mut this.screen {
                            f.external.indexer_type = id.into();
                            cx.notify();
                        }
                    }))
                })),
            )
            .child(Input::new(&ext.indexer_url).cleanable(true))
            .child(
                h_flex()
                    .gap_2()
                    .child(div().flex_1().child(Input::new(&ext.indexer_name).cleanable(true)))
                    .child(div().flex_1().child(Input::new(&ext.indexer_key).cleanable(true)))
                    .child(
                        Button::new("ext-ix-add")
                            .primary()
                            .small()
                            .disabled(busy)
                            .label("Add")
                            .on_click(cx.listener(|this, _, window, cx| this.add_indexer(window, cx))),
                    ),
            )
    }

    fn render_usenet_section(&self, ext: &ExternalSettingsState, cx: &mut Context<Self>) -> Div {
        let servers = ext.config.as_ref().map(|c| c.usenet.servers.clone()).unwrap_or_default();
        let bridge_has_key = ext.config.as_ref().is_some_and(|c| c.usenet.bridge.has_api_key);
        let busy = ext.busy;

        v_flex()
            .gap_2()
            .pt_2()
            .border_t_1()
            .border_color(divider())
            .child(subheading("USENET (NNTP & HTTP BRIDGE)"))
            .children(servers.into_iter().enumerate().map(|(i, s)| {
                let id_test = s.id.clone();
                let id_rm = s.id.clone();
                let meta = format!(
                    "{}:{} · {} · {}",
                    s.host,
                    s.port,
                    if s.tls { "TLS" } else { "Plain" },
                    if s.has_password { "auth set" } else { "no pass" }
                );
                h_flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px_3()
                    .py_2()
                    .rounded(px(10.))
                    .bg(rgb(BG))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(div().text_xs().font_weight(FontWeight::MEDIUM).truncate().child(s.name))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta)),
                    )
                    .child(
                        h_flex()
                            .gap_1()
                            .child(
                                Button::new(SharedString::from(format!("ext-nntp-test-{i}")))
                                    .ghost()
                                    .small()
                                    .disabled(busy)
                                    .label("Test")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.test_external_target("usenet", Some(id_test.clone()), None, cx);
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("ext-nntp-rm-{i}")))
                                    .ghost()
                                    .small()
                                    .disabled(busy)
                                    .label("Remove")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.remove_usenet_server(id_rm.clone(), window, cx);
                                    })),
                            ),
                    )
            }))
            .child(
                h_flex()
                    .gap_2()
                    .child(div().flex_1().child(Input::new(&ext.usenet_host).cleanable(true)))
                    .child(div().w(px(84.)).child(Input::new(&ext.usenet_port)))
                    .child(
                        Checkbox::new("ext-nntp-tls")
                            .checked(ext.usenet_tls)
                            .label("TLS")
                            .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                if let Screen::Settings(f) = &mut this.screen {
                                    f.external.usenet_tls = *checked;
                                    cx.notify();
                                }
                            })),
                    ),
            )
            .child(
                h_flex()
                    .gap_2()
                    .child(div().flex_1().child(Input::new(&ext.usenet_user).cleanable(true)))
                    .child(div().flex_1().child(Input::new(&ext.usenet_pass).cleanable(true)))
                    .child(
                        Button::new("ext-nntp-add")
                            .primary()
                            .small()
                            .disabled(busy)
                            .label("Add NNTP")
                            .on_click(cx.listener(|this, _, window, cx| this.add_usenet_server(window, cx))),
                    ),
            )
            .child(self.render_usenet_bridge_controls(ext, bridge_has_key, cx))
    }

    fn render_usenet_bridge_controls(
        &self,
        ext: &ExternalSettingsState,
        bridge_has_key: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let busy = ext.busy;
        v_flex()
            .gap_2()
            .child(
                Checkbox::new("ext-bridge-enabled")
                    .checked(ext.bridge_enabled)
                    .label("Use Usenet HTTP bridge (NZBDav / AltMount / SABnzbd)")
                    .on_click(cx.listener(|this, checked: &bool, _, cx| {
                        if let Screen::Settings(f) = &mut this.screen {
                            f.external.bridge_enabled = *checked;
                            cx.notify();
                        }
                    })),
            )
            .when(ext.bridge_enabled, |col| {
                col.child(
                    h_flex().gap_1p5().children(USENET_BRIDGE_TYPES.iter().map(|&(id, lbl)| {
                        let sel = ext.bridge_type == id;
                        let btn = Button::new(SharedString::from(format!("ext-bridge-type-{id}"))).small().label(lbl);
                        let btn = if sel { btn.primary() } else { btn.ghost() };
                        btn.on_click(cx.listener(move |this, _, _, cx| {
                            if let Screen::Settings(f) = &mut this.screen {
                                f.external.bridge_type = id.into();
                                cx.notify();
                            }
                        }))
                    })),
                )
                .child(
                    h_flex()
                        .gap_2()
                        .child(div().flex_1().child(Input::new(&ext.bridge_url).cleanable(true)))
                        .child(div().w(px(190.)).child(Input::new(&ext.bridge_key).cleanable(true)))
                        .child(
                            Button::new("ext-bridge-save")
                                .primary()
                                .small()
                                .disabled(busy)
                                .label(if bridge_has_key { "Save Bridge" } else { "Save" })
                                .on_click(cx.listener(|this, _, window, cx| this.save_usenet_bridge(window, cx))),
                        ),
                )
            })
    }

    fn render_torrent_section(&self, form: &SettingsForm, cx: &mut Context<Self>) -> Div {
        let ext = &form.external;
        let busy = ext.busy;
        let enforced_by_private = form.private_routing || self.settings.private_routing;
        let status_line = ext
            .config
            .as_ref()
            .map(|c| format_torrent_status_line(&c.capabilities, enforced_by_private))
            .unwrap_or_else(|| "Embedded BitTorrent engine ready".into());

        v_flex()
            .gap_2()
            .pt_2()
            .border_t_1()
            .border_color(divider())
            .child(subheading("EMBEDDED BITTORRENT ENGINE"))
            .child(div().text_xs().text_color(rgb(DIM)).child(status_line))
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .child(
                        Checkbox::new("ext-torrent-enabled")
                            .checked(ext.torrent_enabled)
                            .disabled(busy)
                            .label("Enable embedded BitTorrent streaming")
                            .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                if let Screen::Settings(f) = &mut this.screen {
                                    f.external.torrent_enabled = *checked;
                                    cx.notify();
                                }
                            })),
                    )
                    .child(
                        Checkbox::new("ext-torrent-dht")
                            .checked(ext.torrent_dht_enabled && !enforced_by_private)
                            .disabled(busy || enforced_by_private)
                            .label("Enable BitTorrent DHT")
                            .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                if let Screen::Settings(f) = &mut this.screen {
                                    f.external.torrent_dht_enabled = *checked;
                                    cx.notify();
                                }
                            })),
                    ),
            )
            .child(self.render_torrent_tuning_fields(ext, cx))
            .child(self.render_torrent_url_actions(ext, cx))
    }

    fn render_torrent_tuning_fields(&self, ext: &ExternalSettingsState, cx: &mut Context<Self>) -> Div {
        let busy = ext.busy;
        v_flex()
            .gap_2()
            .child(
                h_flex()
                    .gap_2()
                    .flex_wrap()
                    .child(
                        v_flex()
                            .w(px(160.))
                            .gap_1()
                            .child(div().text_xs().text_color(rgb(DIM)).child("Cache limit (MB)"))
                            .child(Input::new(&ext.torrent_cache_mb)),
                    )
                    .child(
                        v_flex()
                            .w(px(160.))
                            .gap_1()
                            .child(div().text_xs().text_color(rgb(DIM)).child("Max connections"))
                            .child(Input::new(&ext.torrent_max_conns)),
                    ),
            )
            .child(
                h_flex()
                    .items_end()
                    .gap_3()
                    .flex_wrap()
                    .child(
                        Checkbox::new("ext-torrent-seeding")
                            .checked(ext.torrent_seeding_enabled)
                            .disabled(busy)
                            .label("Seed completed pieces")
                            .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                if let Screen::Settings(f) = &mut this.screen {
                                    f.external.torrent_seeding_enabled = *checked;
                                    cx.notify();
                                }
                            })),
                    )
                    .child(
                        v_flex()
                            .w(px(160.))
                            .gap_1()
                            .child(div().text_xs().text_color(rgb(DIM)).child("Max upload (KB/s)"))
                            .child(Input::new(&ext.torrent_max_upload_kbps)),
                    )
                    .child(
                        v_flex()
                            .w(px(160.))
                            .gap_1()
                            .child(div().text_xs().text_color(rgb(DIM)).child("Seed ratio limit"))
                            .child(Input::new(&ext.torrent_seed_ratio)),
                    ),
            )
    }

    fn render_torrent_url_actions(&self, ext: &ExternalSettingsState, cx: &mut Context<Self>) -> Div {
        let busy = ext.busy;
        h_flex()
            .gap_2()
            .child(div().flex_1().child(Input::new(&ext.torrent_url).cleanable(true)))
            .child(
                Button::new("ext-torrent-save")
                    .primary()
                    .small()
                    .disabled(busy)
                    .label("Save")
                    .on_click(cx.listener(|this, _, window, cx| this.save_torrent_config(window, cx))),
            )
            .child(
                Button::new("ext-torrent-test")
                    .ghost()
                    .small()
                    .disabled(busy)
                    .label("Test")
                    .on_click(cx.listener(|this, _, _, cx| {
                        let cfg = match &this.screen {
                            Screen::Settings(f) => {
                                let url = f.external.torrent_url.read(cx).value().trim().to_string();
                                (!url.is_empty()).then(|| {
                                    json!({ "enabled": f.external.torrent_enabled, "engineUrl": url })
                                })
                            }
                            _ => None,
                        };
                        this.test_external_target("torrent", None, cfg, cx);
                    })),
            )
    }

    fn render_p2p_magnet_index_section(&self, form: &SettingsForm, cx: &mut Context<Self>) -> Div {
        let ext = &form.external;
        let busy = ext.busy;
        let enforced_by_private = form.private_routing || self.settings.private_routing;
        let active = ext
            .config
            .as_ref()
            .map(|c| c.capabilities.p2p_magnet_index)
            .unwrap_or(ext.share_magnet_index && !enforced_by_private);
        let status_txt = if enforced_by_private {
            "Paused while Private Routing is active"
        } else if active {
            "Sharing pulled magnet links on PearTube P2P"
        } else {
            "Disabled"
        };

        v_flex()
            .gap_2()
            .pt_2()
            .border_t_1()
            .border_color(divider())
            .child(subheading("P2P MAGNET INDEX"))
            .child(
                div()
                    .text_xs()
                    .text_color(if enforced_by_private { rgb(WARN) } else { rgb(DIM) })
                    .child(status_txt),
            )
            .child(
                Checkbox::new("ext-share-magnet-index")
                    .checked(ext.share_magnet_index && !enforced_by_private)
                    .disabled(busy || enforced_by_private)
                    .label("Share pulled public magnet records on PearTube's P2P search network")
                    .on_click(cx.listener(|this, checked: &bool, window, cx| {
                        if let Screen::Settings(f) = &mut this.screen {
                            f.external.share_magnet_index = *checked;
                        }
                        this.save_share_magnet_index(*checked, window, cx);
                    })),
            )
            .when(enforced_by_private, |col| {
                col.child(
                    div()
                        .text_xs()
                        .text_color(rgb(WARN))
                        .child("Private Routing keeps public P2P magnet index sharing paused."),
                )
            })
    }

    fn render_home_relay_section(&self, ext: &ExternalSettingsState, cx: &mut Context<Self>) -> Div {
        let busy = ext.busy;
        let has_tok = ext.config.as_ref().is_some_and(|c| c.home_relay.has_api_token);
        let tok_preview = ext
            .config
            .as_ref()
            .map(|c| c.home_relay.api_token_preview.clone())
            .unwrap_or_default();

        v_flex()
            .gap_2()
            .pt_2()
            .border_t_1()
            .border_color(divider())
            .child(subheading("HOME RELAY HANDOFF"))
            .child(
                Checkbox::new("ext-home-relay-enabled")
                    .checked(ext.home_relay_enabled)
                    .label("Delegate \"Save to PearTube\" jobs to an always-on Home Relay")
                    .on_click(cx.listener(|this, checked: &bool, _, cx| {
                        if let Screen::Settings(f) = &mut this.screen {
                            f.external.home_relay_enabled = *checked;
                            cx.notify();
                        }
                    })),
            )
            .when(has_tok && !tok_preview.is_empty(), |col| {
                col.child(
                    div()
                        .text_xs()
                        .text_color(rgb(DIM))
                        .child(format!("Saved relay token: {tok_preview}")),
                )
            })
            .child(
                h_flex()
                    .gap_2()
                    .child(div().flex_1().child(Input::new(&ext.home_relay_url).cleanable(true)))
                    .child(div().flex_1().child(Input::new(&ext.home_relay_token).cleanable(true)))
                    .child(
                        Button::new("ext-home-relay-save")
                            .primary()
                            .small()
                            .disabled(busy)
                            .label("Save")
                            .on_click(cx.listener(|this, _, window, cx| this.save_home_relay_config(window, cx))),
                    )
                    .child(
                        Button::new("ext-home-relay-test")
                            .ghost()
                            .small()
                            .disabled(busy)
                            .label("Test")
                            .on_click(cx.listener(|this, _, _, cx| {
                                let cfg = match &this.screen {
                                    Screen::Settings(f) => {
                                        let u = f.external.home_relay_url.read(cx).value().trim().to_string();
                                        let t = f.external.home_relay_token.read(cx).value().trim().to_string();
                                        let mut obj = serde_json::Map::new();
                                        if !u.is_empty() {
                                            obj.insert("url".into(), Value::String(u));
                                        }
                                        if !t.is_empty() {
                                            obj.insert("apiToken".into(), Value::String(t));
                                        }
                                        (!obj.is_empty()).then_some(Value::Object(obj))
                                    }
                                    _ => None,
                                };
                                this.test_external_target("homeRelay", None, cfg, cx);
                            })),
                    ),
            )
            .child(
                div()
                    .text_xs()
                    .text_color(rgb(DIM))
                    .child("With a URL set, this device also connects directly to that relay when both are at home."),
            )
            .when_some(ext.account_copy_switch(cx), |col, switch| {
                col.child(
                    Checkbox::new("ext-home-relay-account-copy")
                        .checked(switch.on)
                        .disabled(!switch.enabled || busy || self.account_copy.running())
                        .label("Keep my account in sync through this relay")
                        .on_click(cx.listener(move |this, _: &bool, window, cx| {
                            this.set_account_copy(switch.wanted(), window, cx);
                        })),
                )
                .child(div().text_xs().text_color(rgb(DIM)).child(switch.explanation()))
                .when_some(
                    ext.config.as_ref().and_then(|c| self.account_copy.error(&c.home_relay.url)),
                    |col, err| col.child(inline_error(err.into())),
                )
            })
    }

    fn render_ranking_section(&self, ext: &ExternalSettingsState, cx: &mut Context<Self>) -> Div {
        let busy = ext.busy;
        v_flex()
            .gap_2()
            .pt_2()
            .border_t_1()
            .border_color(divider())
            .child(subheading("MAX RESOLUTION & RANKING"))
            .child(
                h_flex()
                    .items_center()
                    .gap_1p5()
                    .flex_wrap()
                    .children(MAX_RESOLUTIONS.iter().map(|&res| {
                        let sel = ext.max_resolution == res;
                        let btn = Button::new(SharedString::from(format!("ext-res-{res}"))).small().label(res);
                        let btn = if sel { btn.primary() } else { btn.ghost() };
                        btn.on_click(cx.listener(move |this, _, window, cx| {
                            if let Screen::Settings(f) = &mut this.screen {
                                f.external.max_resolution = res.into();
                            }
                            this.save_external_ranking(window, cx);
                        }))
                    })),
            )
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .child(
                        Checkbox::new("ext-pref-cached")
                            .checked(ext.prefer_cached)
                            .label("Prefer cached")
                            .on_click(cx.listener(|this, checked: &bool, window, cx| {
                                if let Screen::Settings(f) = &mut this.screen {
                                    f.external.prefer_cached = *checked;
                                }
                                this.save_external_ranking(window, cx);
                            })),
                    )
                    .child(
                        Checkbox::new("ext-pref-hdr")
                            .checked(ext.prefer_hdr)
                            .label("Prefer HDR / DV")
                            .on_click(cx.listener(|this, checked: &bool, window, cx| {
                                if let Screen::Settings(f) = &mut this.screen {
                                    f.external.prefer_hdr = *checked;
                                }
                                this.save_external_ranking(window, cx);
                            })),
                    )
                    .child(
                        Checkbox::new("ext-excl-cam")
                            .checked(ext.exclude_cam)
                            .label("Exclude CAM/TS")
                            .on_click(cx.listener(|this, checked: &bool, window, cx| {
                                if let Screen::Settings(f) = &mut this.screen {
                                    f.external.exclude_cam = *checked;
                                }
                                this.save_external_ranking(window, cx);
                            })),
                    ),
            )
            .child(
                Checkbox::new("ext-allow-clearnet")
                    .checked(ext.allow_clearnet)
                    .disabled(busy)
                    .label("Allow external providers over clearnet when Private Routing is enabled")
                    .on_click(cx.listener(|this, checked: &bool, window, cx| {
                        if let Screen::Settings(f) = &mut this.screen {
                            f.external.allow_clearnet = *checked;
                        }
                        this.save_external_ranking(window, cx);
                    })),
            )
            .when(self.settings.private_routing && !ext.allow_clearnet, |col| {
                col.child(
                    div()
                        .text_xs()
                        .text_color(rgb(WARN))
                        .child("Private Routing is active: external providers are paused unless you opt in above."),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::external_api::{ExternalCapabilities, TorrentStatusView};

    use super::{TorrentFormInputs, build_torrent_patch, format_torrent_status_line};

    #[test]
    fn build_torrent_patch_validates_bounds_and_formats_payload() {
        let valid = TorrentFormInputs {
            enabled: true,
            engine_url: "",
            cache_mb: "2048",
            max_conns: "64",
            seeding_enabled: true,
            max_upload_kbps: "500",
            seed_ratio: "1.5",
            dht_enabled: true,
        };
        let patch = build_torrent_patch(&valid, false).expect("valid patch");
        assert_eq!(patch["torrent"]["enabled"], json!(true));
        assert_eq!(patch["torrent"]["cacheMaxMb"], json!(2048));
        assert_eq!(patch["torrent"]["maxConnections"], json!(64));
        assert_eq!(patch["torrent"]["seedingEnabled"], json!(true));
        assert_eq!(patch["torrent"]["maxUploadKbps"], json!(500));
        assert_eq!(patch["torrent"]["seedRatioLimit"], json!(1.5));
        assert_eq!(patch["torrent"]["dhtEnabled"], json!(true));

        let low_cache = TorrentFormInputs { cache_mb: "32", ..valid };
        assert!(build_torrent_patch(&low_cache, false).is_err());

        let high_conns = TorrentFormInputs { max_conns: "512", ..valid };
        assert!(build_torrent_patch(&high_conns, false).is_err());

        let neg_ratio = TorrentFormInputs { seed_ratio: "-1", ..valid };
        assert!(build_torrent_patch(&neg_ratio, false).is_err());

        let bad_url = TorrentFormInputs { engine_url: "ftp://bad", ..valid };
        assert!(build_torrent_patch(&bad_url, false).is_err());
    }

    #[test]
    fn build_torrent_patch_normalizes_scheme_and_negative_zero() {
        let base = TorrentFormInputs {
            enabled: true,
            engine_url: "",
            cache_mb: "2048",
            max_conns: "64",
            seeding_enabled: true,
            max_upload_kbps: "500",
            seed_ratio: "1.5",
            dht_enabled: true,
        };

        let upper_http = TorrentFormInputs {
            engine_url: "HTTP://127.0.0.1:8090",
            ..base
        };
        let upper_patch = build_torrent_patch(&upper_http, false).expect("uppercase scheme valid");
        assert_eq!(upper_patch["torrent"]["engineUrl"], json!("HTTP://127.0.0.1:8090"));

        let empty_host = TorrentFormInputs { engine_url: "http://", ..base };
        assert!(build_torrent_patch(&empty_host, false).is_err());

        let space_url = TorrentFormInputs {
            engine_url: "http://foo bar",
            ..base
        };
        assert!(build_torrent_patch(&space_url, false).is_err());

        let neg_zero = TorrentFormInputs { seed_ratio: "-0.0", ..base };
        let neg_zero_patch = build_torrent_patch(&neg_zero, false).expect("-0.0 normalized");
        let ratio = neg_zero_patch["torrent"]["seedRatioLimit"].as_f64().expect("f64");
        assert_eq!(ratio, 0.0);
        assert!(ratio.is_sign_positive());
        assert_eq!(neg_zero_patch["torrent"]["seedRatioLimit"].to_string(), "0.0");
    }

    #[test]
    fn build_torrent_patch_omits_dht_when_private_routing_enabled() {
        let inputs = TorrentFormInputs {
            enabled: true,
            engine_url: "",
            cache_mb: "2048",
            max_conns: "64",
            seeding_enabled: false,
            max_upload_kbps: "0",
            seed_ratio: "1.0",
            dht_enabled: false,
        };
        let priv_patch = build_torrent_patch(&inputs, true).expect("private patch");
        assert!(priv_patch["torrent"].get("dhtEnabled").is_none());

        let pub_inputs = TorrentFormInputs { dht_enabled: true, ..inputs };
        let pub_patch = build_torrent_patch(&pub_inputs, false).expect("public patch");
        assert_eq!(pub_patch["torrent"]["dhtEnabled"], json!(true));
    }

    #[test]
    fn format_torrent_status_line_never_mentions_needs_engine() {
        let embedded = ExternalCapabilities {
            torrent: TorrentStatusView {
                available: true,
                mode: "embedded".into(),
                active_torrents: 2,
                cache_bytes: 1024 * 1024,
                cache_max_bytes: 2 * 1024 * 1024 * 1024,
                seeding_enabled: true,
                ..Default::default()
            },
            ..Default::default()
        };
        let line = format_torrent_status_line(&embedded, false);
        assert!(line.contains("Embedded BitTorrent"));
        assert!(line.contains("2 active"));
        assert!(line.contains("Seeding on"));
        assert!(!line.contains("needs_engine"));

        let http_cap = ExternalCapabilities {
            torrent: TorrentStatusView {
                available: true,
                mode: "http-engine".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        let http_line = format_torrent_status_line(&http_cap, true);
        assert!(http_line.contains("External HTTP BitTorrent engine"));
        assert!(http_line.contains("Private Routing"));
        assert!(!http_line.contains("needs_engine"));

        let disabled = ExternalCapabilities::default();
        let dis_line = format_torrent_status_line(&disabled, false);
        assert!(dis_line.contains("BitTorrent disabled"));
        assert!(!dis_line.contains("needs_engine"));
    }
}
