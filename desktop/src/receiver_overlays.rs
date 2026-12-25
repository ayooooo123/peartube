//! 10-foot overlays & configuration tabs for `PearTubeReceiver`:
//! - Provider Settings (`GET/PUT /v1/external/config`, `POST /v1/external/test`)
//! - Account Pairing, Passphrase Vault & Sync (`pair_join`, `pair_start`, `vault_*`, `account_*`)
//! - Modal overlays: Cast QR, Sources/Versions Picker, Pair Join, Pair Approve, Vault, Album/Series Detail.

#![forbid(unsafe_code)]

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::Input;
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::external_api::{
    DEBRID_PROVIDERS, DebridProviderView, ExternalSearchResult, INDEXER_TYPES, IndexerView,
    MAX_RESOLUTIONS, USENET_BRIDGE_TYPES, UsenetServerView, debrid_label, indexer_label,
};
use peartube::video_queue::{VideoQueueItem, build_library_series_queue};
use peartube::worker::{CREATOR_DEVICE_TEXT, REMOVE_DEVICE_TEXT};
use serde_json::{Value, json};

use crate::TvReceiverApp;
use crate::qr::qr_card;
use crate::receiver_screens::{badge_pill, tv_album_sleeve};
use crate::receiver_state::{
    KEEP_SECRET, SourcesOverlayAction, TvFocusZone, TvOverlay, TvSourcesPickerState, TvTrackItem,
    build_home_relay_test_config, build_sources_overlay_actions, can_save_candidate, format_bytes, shown_identity,
};
use crate::theme::{
    ACCENT, BG, BRAND, BRAND_HOVER, CARD, CARD_ELEVATED, DANGER, DIM, PEARL,
    card_surface, divider, float_edge,
    RING,
};

fn dpad_wrap(focused: bool, child: impl IntoElement) -> Div {
    div()
        .rounded(px(10.))
        .border_2()
        .border_color(if focused { rgb(RING) } else { transparent_black().into() })
        .child(child)
}

pub fn serialize_debrid(d: &DebridProviderView) -> Value {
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

pub fn serialize_indexer(ix: &IndexerView) -> Value {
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

pub fn serialize_usenet_server(s: &UsenetServerView) -> Value {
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

fn modal_shell(
    title: &str,
    subtitle: &str,
    max_w: f32,
    close_focused: bool,
    on_close: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    body: Div,
) -> Stateful<Div> {
    div()
        .id("tv-modal-backdrop")
        .absolute()
        .inset_0()
        .bg(hsla(0., 0., 0., 0.78))
        .flex()
        .items_center()
        .justify_center()
        .p_6()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(
            v_flex()
                .w_full()
                .max_w(px(max_w))
                .max_h(px(640.))
                .p_6()
                .gap_4()
                .rounded(px(22.))
                .bg(rgb(CARD))
                .border_1()
                .border_color(float_edge())
                .child(
                    h_flex()
                        .justify_between()
                        .items_start()
                        .gap_3()
                        .child(
                            v_flex()
                                .flex_1()
                                .gap_1()
                                .child(div().text_xl().font_weight(FontWeight::BOLD).child(title.to_string()))
                                .when(!subtitle.is_empty(), |c| {
                                    c.child(div().text_xs().text_color(rgb(DIM)).child(subtitle.to_string()))
                                }),
                        )
                        .child(dpad_wrap(
                            close_focused,
                            Button::new("tv-modal-close").ghost().small().icon(Icon::new(Lucide::X)).on_click(on_close),
                        )),
                )
                .child(
                    v_flex()
                        .id("tv-modal-scroll")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scrollbar()
                        .gap_3()
                        .child(body),
                ),
        )
}

fn card_box(title: &str, body: Div) -> Div {
    card_surface()
        .flex()
        .flex_col()
        .p_5()
        .gap_3()
        .rounded(px(18.))
        .child(div().text_base().font_weight(FontWeight::BOLD).child(title.to_string()))
        .child(body)
}

impl TvReceiverApp {
    pub fn render_providers_tab(&self, cx: &mut Context<Self>) -> Div {
        let sub_focused = self.nav.zone == TvFocusZone::SubBar && self.overlay.is_none();
        let content_focused = self.nav.zone == TvFocusZone::Content && self.overlay.is_none();
        let summary = match &self.ext_config {
            Some(c) => format!(
                "{} · {} debrid · {} indexers · Usenet {} · Torrent {}",
                if c.capabilities.ready { "Ready" } else { "Needs indexer + provider" },
                c.capabilities.debrid_count,
                c.capabilities.indexer_count,
                if c.capabilities.usenet_ready { "on" } else { "off" },
                if c.capabilities.torrent.available { c.capabilities.torrent.mode.as_str() } else { "off" }
            ),
            None if self.ext_loading => "Loading provider config…".into(),
            None => "Provider settings load when the local API is ready.".into(),
        };

        v_flex()
            .gap_5()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        v_flex()
                            .gap_1()
                            .child(div().text_2xl().font_weight(FontWeight::BOLD).child("Streaming Providers"))
                            .child(div().text_xs().text_color(rgb(BRAND_HOVER)).child(summary)),
                    )
                    .child(dpad_wrap(
                        sub_focused && self.nav.sub_idx == 0,
                        Button::new("prov-refresh").ghost().small().disabled(self.ext_loading).label("Refresh").on_click(cx.listener(|this, _, window, cx| {
                            this.load_external_config(window, cx);
                        })),
                    )),
            )
            .when_some(self.ext_error.clone(), |c, e| c.child(div().text_sm().text_color(rgb(DANGER)).child(e)))
            .when_some(self.ext_notice.clone(), |c, n| c.child(div().text_sm().text_color(rgb(ACCENT)).child(n)))
            .child(self.render_debrid_card(content_focused, cx))
            .child(self.render_indexers_card(content_focused, cx))
            .child(self.render_usenet_card(content_focused, cx))
            .child(self.render_torrent_and_relay_card(content_focused, cx))
            .child(self.render_ranking_card(content_focused, cx))
    }

    fn render_debrid_card(&self, content_focused: bool, cx: &mut Context<Self>) -> Div {
        let list = self.ext_config.as_ref().map(|c| c.debrid.clone()).unwrap_or_default();
        let busy = self.ext_busy;
        card_box(
            "Debrid Providers",
            v_flex()
                .gap_3()
                .children(list.into_iter().enumerate().map(|(i, d)| {
                    let id_t = d.id.clone();
                    let id_r = d.id.clone();
                    h_flex()
                        .justify_between()
                        .items_center()
                        .p_3()
                        .rounded(px(10.))
                        .bg(rgb(BG))
                        .child(
                            v_flex()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(d.name))
                                .child(div().text_xs().text_color(rgb(DIM)).child(format!("{} · {}", debrid_label(&d.provider_type), if d.has_api_key { d.api_key_preview } else { "no key".into() }))),
                        )
                        .child(
                            h_flex()
                                .gap_2()
                                .child(Button::new(SharedString::from(format!("tv-deb-t-{i}"))).ghost().small().disabled(busy).label("Test").on_click(cx.listener(move |this, _, _, cx| {
                                    this.test_external_provider("debrid", Some(id_t.clone()), None, cx);
                                })))
                                .child(Button::new(SharedString::from(format!("tv-deb-r-{i}"))).ghost().small().disabled(busy).label("Remove").on_click(cx.listener(move |this, _, window, cx| {
                                    this.remove_debrid_provider(id_r.clone(), window, cx);
                                }))),
                        )
                }))
                .child(
                    h_flex().gap_1p5().flex_wrap().children(DEBRID_PROVIDERS.iter().map(|(id, lbl)| {
                        let sel = self.debrid_type == *id;
                        let pid = (*id).to_string();
                        let b = Button::new(SharedString::from(format!("tv-deb-type-{id}"))).small().label(*lbl);
                        let b = if sel { b.primary() } else { b.ghost() };
                        b.on_click(cx.listener(move |this, _, _, cx| {
                            this.debrid_type = pid.clone();
                            cx.notify();
                        }))
                    })),
                )
                .child(
                    h_flex()
                        .gap_2()
                        .child(div().w(px(160.)).child(Input::new(&self.debrid_name)))
                        .child(div().flex_1().child(Input::new(&self.debrid_key)))
                        .child(div().w(px(200.)).child(Input::new(&self.debrid_base_url)))
                        .child(dpad_wrap(
                            content_focused && self.nav.content_idx == 0,
                            Button::new("tv-deb-add").primary().small().disabled(busy).label("Add").on_click(cx.listener(|this, _, window, cx| {
                                this.add_debrid_provider(window, cx);
                            })),
                        )),
                ),
        )
    }

    fn render_indexers_card(&self, content_focused: bool, cx: &mut Context<Self>) -> Div {
        let list = self.ext_config.as_ref().map(|c| c.indexers.clone()).unwrap_or_default();
        let busy = self.ext_busy;
        card_box(
            "Indexers",
            v_flex()
                .gap_3()
                .children(list.into_iter().enumerate().map(|(i, ix)| {
                    let id_t = ix.id.clone();
                    let id_r = ix.id.clone();
                    h_flex()
                        .justify_between()
                        .items_center()
                        .p_3()
                        .rounded(px(10.))
                        .bg(rgb(BG))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(ix.name))
                                .child(div().text_xs().text_color(rgb(DIM)).truncate().child(format!("{} · {}", indexer_label(&ix.indexer_type), ix.url))),
                        )
                        .child(
                            h_flex()
                                .gap_2()
                                .child(Button::new(SharedString::from(format!("tv-ix-t-{i}"))).ghost().small().disabled(busy).label("Test").on_click(cx.listener(move |this, _, _, cx| {
                                    this.test_external_provider("indexer", Some(id_t.clone()), None, cx);
                                })))
                                .child(Button::new(SharedString::from(format!("tv-ix-r-{i}"))).ghost().small().disabled(busy).label("Remove").on_click(cx.listener(move |this, _, window, cx| {
                                    this.remove_indexer(id_r.clone(), window, cx);
                                }))),
                        )
                }))
                .child(
                    h_flex().gap_1p5().flex_wrap().children(INDEXER_TYPES.iter().map(|(id, lbl)| {
                        let sel = self.indexer_type == *id;
                        let iid = (*id).to_string();
                        let b = Button::new(SharedString::from(format!("tv-ix-type-{id}"))).small().label(*lbl);
                        let b = if sel { b.primary() } else { b.ghost() };
                        b.on_click(cx.listener(move |this, _, _, cx| {
                            this.indexer_type = iid.clone();
                            cx.notify();
                        }))
                    })),
                )
                .child(
                    h_flex()
                        .gap_2()
                        .child(div().w(px(160.)).child(Input::new(&self.indexer_name)))
                        .child(div().flex_1().child(Input::new(&self.indexer_url)))
                        .child(div().w(px(170.)).child(Input::new(&self.indexer_key)))
                        .child(dpad_wrap(
                            content_focused && self.nav.content_idx == 1,
                            Button::new("tv-ix-add").primary().small().disabled(busy).label("Add").on_click(cx.listener(|this, _, window, cx| {
                                this.add_indexer(window, cx);
                            })),
                        )),
                ),
        )
    }

    fn render_usenet_card(&self, content_focused: bool, cx: &mut Context<Self>) -> Div {
        let servers = self.ext_config.as_ref().map(|c| c.usenet.servers.clone()).unwrap_or_default();
        let busy = self.ext_busy;
        card_box(
            "Usenet (NNTP + HTTP Bridge)",
            v_flex()
                .gap_3()
                .children(servers.into_iter().enumerate().map(|(i, s)| {
                    let id_t = s.id.clone();
                    let id_r = s.id.clone();
                    h_flex()
                        .justify_between()
                        .items_center()
                        .p_3()
                        .rounded(px(10.))
                        .bg(rgb(BG))
                        .child(div().text_xs().child(format!("{}:{} ({})", s.host, s.port, if s.tls { "TLS" } else { "Plain" })))
                        .child(
                            h_flex()
                                .gap_2()
                                .child(Button::new(SharedString::from(format!("tv-nntp-t-{i}"))).ghost().small().disabled(busy).label("Test").on_click(cx.listener(move |this, _, _, cx| {
                                    this.test_external_provider("usenet", Some(id_t.clone()), None, cx);
                                })))
                                .child(Button::new(SharedString::from(format!("tv-nntp-r-{i}"))).ghost().small().disabled(busy).label("Remove").on_click(cx.listener(move |this, _, window, cx| {
                                    this.remove_usenet_server(id_r.clone(), window, cx);
                                }))),
                        )
                }))
                .child(
                    h_flex()
                        .gap_2()
                        .items_center()
                        .child(div().flex_1().child(Input::new(&self.usenet_host)))
                        .child(div().w(px(85.)).child(Input::new(&self.usenet_port)))
                        .child(div().w(px(130.)).child(Input::new(&self.usenet_user)))
                        .child(div().w(px(130.)).child(Input::new(&self.usenet_pass)))
                        .child(Checkbox::new("tv-nntp-tls").checked(self.usenet_tls).label("TLS").on_click(cx.listener(|this, v, _, cx| {
                            this.usenet_tls = *v;
                            cx.notify();
                        })))
                        .child(dpad_wrap(
                            content_focused && self.nav.content_idx == 2,
                            Button::new("tv-nntp-add").primary().small().disabled(busy).label("Add NNTP").on_click(cx.listener(|this, _, window, cx| {
                                this.add_usenet_server(window, cx);
                            })),
                        )),
                )
                .child(
                    h_flex()
                        .gap_2()
                        .items_center()
                        .pt_2()
                        .border_t_1()
                        .border_color(divider())
                        .child(Checkbox::new("tv-br-en").checked(self.bridge_enabled).label("HTTP Bridge").on_click(cx.listener(|this, v, _, cx| {
                            this.bridge_enabled = *v;
                            cx.notify();
                        })))
                        .children(USENET_BRIDGE_TYPES.iter().map(|(id, lbl)| {
                            let sel = self.bridge_type == *id;
                            let bt = (*id).to_string();
                            let b = Button::new(SharedString::from(format!("tv-br-{id}"))).small().label(*lbl);
                            let b = if sel { b.primary() } else { b.ghost() };
                            b.on_click(cx.listener(move |this, _, _, cx| {
                                this.bridge_type = bt.clone();
                                cx.notify();
                            }))
                        }))
                        .child(div().flex_1().child(Input::new(&self.bridge_url)))
                        .child(div().w(px(160.)).child(Input::new(&self.bridge_key)))
                        .child(dpad_wrap(
                            content_focused && self.nav.content_idx == 3,
                            Button::new("tv-br-save").primary().small().disabled(busy).label("Save").on_click(cx.listener(|this, _, window, cx| {
                                this.save_usenet_bridge(window, cx);
                            })),
                        )),
                ),
        )
    }

    fn render_torrent_and_relay_card(&self, content_focused: bool, cx: &mut Context<Self>) -> Div {
        let busy = self.ext_busy;
        card_box(
            "Direct BitTorrent & Home Relay",
            v_flex()
                .gap_3()
                .child(
                    h_flex()
                        .gap_2()
                        .items_center()
                        .child(Checkbox::new("tv-tor-en").checked(self.torrent_enabled).label("BitTorrent").on_click(cx.listener(|this, v, _, cx| {
                            this.torrent_enabled = *v;
                            cx.notify();
                        })))
                        .child(div().flex_1().child(Input::new(&self.torrent_url)))
                        .child(dpad_wrap(
                            content_focused && self.nav.content_idx == 4,
                            Button::new("tv-tor-test").ghost().small().disabled(busy).label("Test").on_click(cx.listener(|this, _, _, cx| {
                                let url = this.torrent_url.read(cx).value().trim().to_string();
                                this.test_external_provider("torrent", None, Some(json!({ "enabled": true, "engineUrl": url })), cx);
                            })),
                        ))
                        .child(dpad_wrap(
                            content_focused && self.nav.content_idx == 5,
                            Button::new("tv-tor-save").primary().small().disabled(busy).label("Save").on_click(cx.listener(|this, _, window, cx| {
                                this.save_torrent_config(window, cx);
                            })),
                        )),
                )
                .child(
                    h_flex()
                        .gap_2()
                        .items_center()
                        .child(Checkbox::new("tv-hr-en").checked(self.home_relay_enabled).label("Home Relay").on_click(cx.listener(|this, v, _, cx| {
                            this.home_relay_enabled = *v;
                            cx.notify();
                        })))
                        .child(div().flex_1().child(Input::new(&self.home_relay_url)))
                        .child(div().w(px(190.)).child(Input::new(&self.home_relay_token)))
                        .child(dpad_wrap(
                            content_focused && self.nav.content_idx == 6,
                            Button::new("tv-hr-test").ghost().small().disabled(busy).label("Test").on_click(cx.listener(|this, _, _, cx| {
                                let url = this.home_relay_url.read(cx).value().trim().to_string();
                                let tok = this.home_relay_token.read(cx).value().trim().to_string();
                                let cfg = build_home_relay_test_config(&url, &tok);
                                this.test_external_provider("homeRelay", None, Some(cfg), cx);
                            })),
                        ))
                        .child(dpad_wrap(
                            content_focused && self.nav.content_idx == 7,
                            Button::new("tv-hr-save").primary().small().disabled(busy).label("Save").on_click(cx.listener(|this, _, window, cx| {
                                this.save_home_relay_config(window, cx);
                            })),
                        )),
                ),
        )
    }

    fn render_ranking_card(&self, content_focused: bool, cx: &mut Context<Self>) -> Div {
        let busy = self.ext_busy;
        card_box(
            "Quality Ranking & Clearnet Guard",
            v_flex()
                .gap_3()
                .child(
                    h_flex()
                        .gap_2()
                        .items_center()
                        .flex_wrap()
                        .child(div().text_xs().text_color(rgb(DIM)).child("Max Resolution:"))
                        .children(MAX_RESOLUTIONS.iter().map(|res| {
                            let sel = self.max_resolution == *res;
                            let r = (*res).to_string();
                            let b = Button::new(SharedString::from(format!("tv-res-{res}"))).small().label(*res);
                            let b = if sel { b.primary() } else { b.ghost() };
                            b.on_click(cx.listener(move |this, _, _, cx| {
                                this.max_resolution = r.clone();
                                cx.notify();
                            }))
                        })),
                )
                .child(
                    h_flex()
                        .gap_4()
                        .flex_wrap()
                        .child(Checkbox::new("tv-rk-cached").checked(self.prefer_cached).label("Prefer cached").on_click(cx.listener(|this, v, _, cx| { this.prefer_cached = *v; cx.notify(); })))
                        .child(Checkbox::new("tv-rk-hdr").checked(self.prefer_hdr).label("Prefer HDR/DV").on_click(cx.listener(|this, v, _, cx| { this.prefer_hdr = *v; cx.notify(); })))
                        .child(Checkbox::new("tv-rk-cam").checked(self.exclude_cam).label("Exclude CAM/TS").on_click(cx.listener(|this, v, _, cx| { this.exclude_cam = *v; cx.notify(); })))
                        .child(Checkbox::new("tv-rk-clr").checked(self.allow_clearnet).label("Allow external over clearnet when Private Routing is on").on_click(cx.listener(|this, v, _, cx| { this.allow_clearnet = *v; cx.notify(); }))),
                )
                .child(h_flex().child(dpad_wrap(
                    content_focused && self.nav.content_idx == 8,
                    Button::new("tv-rk-save").primary().small().disabled(busy).label("Save Ranking & Privacy").on_click(cx.listener(|this, _, window, cx| {
                        this.save_ranking_config(window, cx);
                    })),
                ))),
        )
    }

    pub fn render_account_tab(&self, cx: &mut Context<Self>) -> Div {
        let sub_focused = self.nav.zone == TvFocusZone::SubBar && self.overlay.is_none();
        let content_focused = self.nav.zone == TvFocusZone::Content && self.overlay.is_none();
        let notice = self.account_notice();
        let sync_line = if let Some((_, detail)) = notice {
            detail.to_string()
        } else if self.vault.configured && self.vault.locked {
            "Vault locked — unlock to sync account state".to_string()
        } else if self.account_sync.open {
            format!(
                "Encrypted sync active · {} records · {} peers",
                self.account_sync.record_count, self.account_sync.authenticated_peers
            )
        } else {
            "Standalone TV — pair with your phone or Mac to sync library, watch history, and providers".into()
        };
        let identity = shown_identity(self.link, self.identity.as_ref());
        let writers = identity.map(|i| i.writers.clone()).unwrap_or_default();
        let can_revoke = identity.and_then(|i| i.role.as_deref()).is_some_and(|r| r == "owner" || r == "mod");
        // A channel's key is the writer key of the device that made it.
        let channel = identity.map(|i| i.channel.clone()).unwrap_or_default();
        let remove_text = (can_revoke && writers.iter().any(|w| !w.self_device && w.key != channel))
            .then(|| div().text_sm().text_color(rgb(DIM)).child(REMOVE_DEVICE_TEXT));

        v_flex()
            .gap_5()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(div().text_2xl().font_weight(FontWeight::BOLD).child("Account, Pairing & TV Settings"))
                    .child(dpad_wrap(
                        sub_focused && self.nav.sub_idx == 0,
                        Button::new("acct-sync-now").ghost().small().disabled(self.account_syncing).label(if self.account_syncing { "Syncing…" } else { "Sync Now" }).on_click(cx.listener(|this, _, window, cx| {
                            this.sync_from_account(window, cx);
                        })),
                    )),
            )
            .when_some(self.notice.clone(), |c, n| c.child(div().text_sm().text_color(rgb(ACCENT)).child(n)))
            .child(card_box(
                "Account Sync & Pairing",
                v_flex()
                    .gap_3()
                    .child(div().text_sm().text_color(rgb(DIM)).child(sync_line))
                    .when_some(identity.filter(|i| !i.channel.is_empty()), |c, id| {
                        c.child(div().text_xs().text_color(rgb(DIM)).child(format!("Channel: {}", id.channel)))
                    })
                    .child(
                        h_flex()
                            .gap_3()
                            .child(dpad_wrap(
                                content_focused && self.nav.content_idx == 0,
                                Button::new("acct-link-tv").primary().disabled(!self.link.can_link()).label("Link TV to Account").on_click(cx.listener(|this, _, window, cx| {
                                    this.pair_error = None;
                                    this.open_overlay(TvOverlay::PairJoin, cx);
                                    window.focus(&this.pair_join_input.read(cx).focus_handle(cx), cx);
                                })),
                            ))
                            .child(dpad_wrap(
                                content_focused && self.nav.content_idx == 1,
                                Button::new("acct-add-dev").ghost().disabled(notice.is_some()).label("Add Another Device").on_click(cx.listener(|this, _, _, cx| {
                                    this.start_add_device(cx);
                                })),
                            )),
                    ),
            ))
            .child(self.render_vault_card(content_focused, cx))
            .when(!writers.is_empty(), |col| {
                col.child(card_box(
                    "Linked Devices",
                    v_flex().gap_2().children(remove_text).children(writers.into_iter().enumerate().map(|(i, w)| {
                        let wkey = w.key.clone();
                        let made_channel = w.key == channel;
                        h_flex()
                            .justify_between()
                            .items_center()
                            .p_3()
                            .rounded(px(10.))
                            .bg(rgb(BG))
                            .child(
                                v_flex()
                                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(if w.self_device { format!("{} (This TV)", if w.alias.is_empty() { &w.key } else { &w.alias }) } else if w.alias.is_empty() { w.key.clone() } else { w.alias.clone() }))
                                    .child(div().text_xs().text_color(rgb(DIM)).child(format!("{} · {}", w.role, w.key)))
                                    .when(made_channel, |info| {
                                        info.child(div().text_xs().text_color(rgb(DIM)).child(CREATOR_DEVICE_TEXT))
                                    }),
                            )
                            .when(can_revoke && !w.self_device && !made_channel, |row| {
                                row.child(Button::new(SharedString::from(format!("acct-rev-{i}"))).ghost().small().label("Remove").on_click(cx.listener(move |this, _, _, cx| {
                                    this.revoke_writer(wkey.clone(), cx);
                                })))
                            })
                    })),
                ))
            })
            .child(self.render_network_storage_card(content_focused, cx))
    }

    fn render_vault_card(&self, content_focused: bool, cx: &mut Context<Self>) -> Div {
        let desc = if !self.vault.configured {
            "Optional passphrase protection for account keys on this TV.".to_string()
        } else if self.vault.locked {
            format!("Vault is locked ({} pending updates).", self.vault.pending_count)
        } else {
            "Vault is unlocked and syncing.".to_string()
        };
        card_box(
            "Passphrase Vault",
            h_flex()
                .justify_between()
                .items_center()
                .gap_3()
                .child(div().text_sm().text_color(rgb(DIM)).child(desc))
                .child(dpad_wrap(
                    content_focused && self.nav.content_idx == 2,
                    if !self.vault.configured {
                        Button::new("vault-setup-btn").ghost().label("Set Up Passphrase").on_click(cx.listener(|this, _, window, cx| {
                            this.vault_error = None;
                            this.open_overlay(TvOverlay::VaultPrompt { setup_mode: true }, cx);
                            window.focus(&this.vault_pass_input.read(cx).focus_handle(cx), cx);
                        }))
                    } else if self.vault.locked {
                        Button::new("vault-unlock-btn").primary().label("Unlock Vault").on_click(cx.listener(|this, _, window, cx| {
                            this.vault_error = None;
                            this.open_overlay(TvOverlay::VaultPrompt { setup_mode: false }, cx);
                            window.focus(&this.vault_pass_input.read(cx).focus_handle(cx), cx);
                        }))
                    } else {
                        Button::new("vault-lock-btn").ghost().label("Lock Vault").on_click(cx.listener(|this, _, _, cx| {
                            this.lock_vault(cx);
                        }))
                    },
                )),
        )
    }

    fn render_network_storage_card(&self, content_focused: bool, cx: &mut Context<Self>) -> Div {
        let used = self
            .status
            .as_ref()
            .map(|s| format!("Using {} of {}", format_bytes(s.cached_bytes), format_bytes(s.cache_max_bytes)))
            .unwrap_or_default();
        card_box(
            "Network & Storage",
            v_flex()
                .gap_3()
                .child(dpad_wrap(
                    content_focused && self.nav.content_idx == 3,
                    Checkbox::new("net-lan").checked(self.net_lan).label("LAN Discovery & Direct Cast").on_click(cx.listener(|this, v, _, cx| { this.net_lan = *v; cx.notify(); })),
                ))
                .child(dpad_wrap(
                    content_focused && self.nav.content_idx == 4,
                    Checkbox::new("net-priv").checked(self.net_private).label("Private 2-Hop P2P Routing").on_click(cx.listener(|this, v, _, cx| { this.net_private = *v; cx.notify(); })),
                ))
                .child(dpad_wrap(
                    content_focused && self.nav.content_idx == 5,
                    Checkbox::new("net-p2p-meta").checked(self.net_p2p_meta).label("P2P-Only Metadata & Artwork").on_click(cx.listener(|this, v, _, cx| { this.net_p2p_meta = *v; cx.notify(); })),
                ))
                .child(
                    h_flex()
                        .justify_between()
                        .items_center()
                        .child(
                            v_flex()
                                .child(div().text_sm().child(format!("Cache Ceiling: {} GB", self.net_cache_gb)))
                                .when(!used.is_empty(), |c| c.child(div().text_xs().text_color(rgb(DIM)).child(used))),
                        )
                        .child(
                            h_flex()
                                .gap_2()
                                .child(dpad_wrap(
                                    content_focused && self.nav.content_idx == 6,
                                    Button::new("net-c-dec").ghost().small().label("-1 GB").on_click(cx.listener(|this, _, _, cx| {
                                        this.net_cache_gb = this.net_cache_gb.saturating_sub(1).max(1);
                                        cx.notify();
                                    })),
                                ))
                                .child(dpad_wrap(
                                    content_focused && self.nav.content_idx == 7,
                                    Button::new("net-c-inc").ghost().small().label("+5 GB").on_click(cx.listener(|this, _, _, cx| {
                                        this.net_cache_gb = (this.net_cache_gb + 5).min(500);
                                        cx.notify();
                                    })),
                                ))
                                .child(dpad_wrap(
                                    content_focused && self.nav.content_idx == 8,
                                    Button::new("net-clear-cache").ghost().small().label("Clear Cache").on_click(cx.listener(|this, _, _, cx| {
                                        this.clear_cache(cx);
                                    })),
                                )),
                        ),
                )
                .child(h_flex().child(dpad_wrap(
                    content_focused && self.nav.content_idx == 9,
                    Button::new("net-apply").primary().label("Apply Network & Storage Settings").on_click(cx.listener(|this, _, window, cx| {
                        this.apply_network_settings(window, cx);
                    })),
                ))),
        )
    }

    pub fn render_overlay(&self, ov: &TvOverlay, cx: &mut Context<Self>) -> Stateful<Div> {
        match ov {
            TvOverlay::CastQr => self.render_cast_qr_overlay(cx),
            TvOverlay::SourcesPicker(picker) => self.render_sources_overlay(picker, cx),
            TvOverlay::PairJoin => self.render_pair_join_overlay(cx),
            TvOverlay::PairApprove => self.render_pair_approve_overlay(cx),
            TvOverlay::VaultPrompt { setup_mode } => self.render_vault_overlay(*setup_mode, cx),
            TvOverlay::AlbumDetail(key) => self.render_album_overlay(key, cx),
            TvOverlay::LibrarySeriesDetail(key) => self.render_series_overlay(key, cx),
            TvOverlay::VideoQueue => self.render_video_queue_overlay(cx),
        }
    }

    fn render_cast_qr_overlay(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let name = self.info.as_ref().map(|i| i.name.clone()).unwrap_or_else(|| self.receiver_name.clone());
        let uri = self.info.as_ref().map(|i| i.pairing_uri.clone()).unwrap_or_default();
        let code = self.info.as_ref().map(|i| i.pair_code.clone()).unwrap_or_default();
        let api = self.api_url.clone().unwrap_or_else(|| "starting…".into());

        modal_shell(
            &format!("Cast to {name}"),
            "Open PearTube on your phone or Mac, click Cast, and choose this TV — or scan the QR code.",
            760.,
            self.overlay_nav_idx == 0,
            cx.listener(|this, _, _, cx| {
                this.overlay = None;
                cx.notify();
            }),
            v_flex().child(
                h_flex()
                    .gap_6()
                    .items_center()
                    .child(if uri.is_empty() {
                        div().size(px(210.)).flex().items_center().justify_center().child(Spinner::new().large()).into_any_element()
                    } else {
                        qr_card(&uri, 210.).into_any_element()
                    })
                    .child(
                        v_flex()
                            .flex_1()
                            .gap_2()
                            .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child("CAST RECEIVER ACTIVE"))
                            .when(!code.is_empty(), |c| c.child(div().text_xl().font_weight(FontWeight::BOLD).child(format!("Code: {code}"))))
                            .child(div().text_xs().text_color(rgb(DIM)).child(format!("Local Peer API: {api}")))
                            .when_some(self.info.as_ref().and_then(|i| i.host.clone()), |c, h| {
                                let port = self.info.as_ref().map(|i| i.port).unwrap_or(0);
                                c.child(div().text_xs().text_color(rgb(DIM)).child(format!("LAN Receiver: {h}:{port}")))
                            }),
                    ),
            ),
        )
    }

    fn render_sources_overlay(&self, picker: &TvSourcesPickerState, cx: &mut Context<Self>) -> Stateful<Div> {
        let sub = if let (Some(s), Some(e)) = (picker.meta.season, picker.meta.episode) {
            format!("S{s:02}E{e:02}")
        } else {
            picker.meta.year.map(|y| y.to_string()).unwrap_or_default()
        };
        let empty_close = picker.result.as_ref().is_none_or(|r| {
            r.peartube.library.is_empty() && r.peartube.global.is_empty() && r.candidates.is_empty()
        });
        modal_shell(
            &format!("Sources · {}", picker.meta.title),
            &sub,
            820.,
            empty_close,
            cx.listener(|this, _, _, cx| {
                this.overlay = None;
                cx.notify();
            }),
            v_flex()
                .gap_3()
                .when_some(picker.error.clone(), |c, e| c.child(div().text_sm().text_color(rgb(DANGER)).child(e)))
                .when_some(picker.notice.clone(), |c, n| c.child(div().text_sm().text_color(rgb(ACCENT)).child(n)))
                .when(picker.loading, |c| {
                    c.child(h_flex().gap_2().py_6().items_center().child(Spinner::new().small()).child(div().text_sm().text_color(rgb(DIM)).child("Searching PearTube & indexers…")))
                })
                .when_some(picker.result.as_ref(), |c, res| {
                    c.child(self.render_sources_body(picker, res, cx))
                }),
        )
    }

    fn render_sources_body(
        &self,
        picker: &TvSourcesPickerState,
        res: &ExternalSearchResult,
        cx: &mut Context<Self>,
    ) -> Div {
        let lib = &res.peartube.library;
        let glob = &res.peartube.global;
        let cands = &res.candidates;
        let home_relay = res.home_relay_configured;
        let bridge_enabled = self.ext_config.as_ref().is_some_and(|cfg| cfg.usenet.bridge.enabled);
        let actions = build_sources_overlay_actions(res, bridge_enabled);
        let focused_action = actions.get(self.overlay_nav_idx).copied();

        v_flex()
            .gap_3()
            .when(!lib.is_empty() || !glob.is_empty(), |col| {
                col.child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child("PEARTUBE NETWORK"))
                    .children(lib.iter().enumerate().map(|(i, item)| {
                        let it = item.clone();
                        let focused = focused_action == Some(SourcesOverlayAction::LibPlay(i));
                        h_flex()
                            .justify_between()
                            .items_center()
                            .p_3()
                            .rounded(px(12.))
                            .bg(rgb(BG))
                            .border_2()
                            .border_color(if focused { rgb(RING) } else { transparent_black().into() })
                            .child(div().text_sm().truncate().child(format!("{} · {}", item.title, format_bytes(item.size))))
                            .child(dpad_wrap(
                                focused,
                                Button::new(SharedString::from(format!("ov-lib-{i}"))).primary().small().label("Play").on_click(cx.listener(move |this, _, window, cx| {
                                    if let Some(client) = this.api_client() {
                                        let entry = it.clone().into_entry(&client);
                                        this.overlay = None;
                                        this.play_local_entry(entry, 0, None, window, cx);
                                    }
                                })),
                            ))
                    }))
                    .children(glob.iter().enumerate().map(|(i, hit)| {
                        let uri = hit.magnet_url.clone();
                        let focused = focused_action == Some(SourcesOverlayAction::GlobPlay(i));
                        h_flex()
                            .justify_between()
                            .items_center()
                            .p_3()
                            .rounded(px(12.))
                            .bg(rgb(BG))
                            .border_2()
                            .border_color(if focused { rgb(RING) } else { transparent_black().into() })
                            .child(div().text_sm().truncate().child(format!("{} · {} · {} relays", hit.title, format_bytes(hit.size), hit.relays)))
                            .child(dpad_wrap(
                                focused,
                                Button::new(SharedString::from(format!("ov-glob-{i}"))).primary().small().label("Play P2P").on_click(cx.listener(move |this, _, window, cx| {
                                    this.overlay = None;
                                    this.open_global_uri(uri.clone(), window, cx);
                                })),
                            ))
                    }))
            })
            .when(!cands.is_empty(), |col| {
                col.child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("EXTERNAL RELEASES"))
                    .children(cands.iter().take(40).enumerate().map(|(i, cand)| {
                        let cid_p = cand.id.clone();
                        let cid_s = cand.id.clone();
                        let meta_p = picker.meta.clone();
                        let meta_s = picker.meta.clone();
                        let resolving = picker.resolving_id.as_deref() == Some(cand.id.as_str());
                        let saving = picker.saving_id.as_deref() == Some(cand.id.as_str());
                        let play_focused = focused_action == Some(SourcesOverlayAction::CandPlay(i));
                        let save_focused = focused_action == Some(SourcesOverlayAction::CandSave(i));
                        let allow_save = can_save_candidate(cand, bridge_enabled);
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_3()
                            .p_3()
                            .rounded(px(12.))
                            .bg(rgb(CARD_ELEVATED))
                            .border_2()
                            .border_color(if play_focused || save_focused { rgb(RING) } else { transparent_black().into() })
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .gap_1()
                                    .child(div().text_sm().font_weight(FontWeight::MEDIUM).truncate().child(cand.title.clone()))
                                    .child(
                                        h_flex()
                                            .gap_1()
                                            .flex_wrap()
                                            .when(cand.cached, |r| r.child(badge_pill("Cached", ACCENT, hsla(142. / 360., 0.65, 0.35, 0.22))))
                                            .when(cand.kind == "nzb", |r| r.child(badge_pill("Usenet", BRAND_HOVER, hsla(256. / 360., 0.8, 0.65, 0.22))))
                                            .children(cand.badges.iter().take(5).map(|b| badge_pill(b.clone(), PEARL, hsla(0., 0., 1., 0.08))))
                                            .child(div().text_xs().text_color(rgb(DIM)).child(format!("{} · {}", format_bytes(cand.size_bytes), cand.indexers.join(", ")))),
                                    ),
                            )
                            .child(
                                h_flex()
                                    .gap_2()
                                    .child(dpad_wrap(
                                        play_focused,
                                        Button::new(SharedString::from(format!("ov-ext-p-{i}"))).primary().small().disabled(picker.resolving_id.is_some()).label(if resolving { "Opening…" } else { "Play" }).on_click(cx.listener(move |this, _, window, cx| {
                                            this.resolve_and_play_candidate(cid_p.clone(), meta_p.clone(), window, cx);
                                        })),
                                    ))
                                    .when(allow_save, |row| {
                                        row.child(dpad_wrap(
                                            save_focused,
                                            Button::new(SharedString::from(format!("ov-ext-s-{i}"))).ghost().small().disabled(picker.saving_id.is_some()).label(if saving { "Saving…" } else if home_relay { "Save to Home Relay" } else { "Save to PearTube" }).on_click(cx.listener(move |this, _, _, cx| {
                                                this.save_candidate(cid_s.clone(), meta_s.clone(), home_relay, cx);
                                            })),
                                        ))
                                    }),
                            )
                    }))
            })
    }

    fn render_pair_join_overlay(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        modal_shell(
            "Link This TV to Your Account",
            "Enter a PT-… invite code, peartube://pair/… link, or 12/24-word recovery phrase.",
            680.,
            false,
            cx.listener(|this, _, _, cx| {
                this.overlay = None;
                cx.notify();
            }),
            v_flex()
                .gap_3()
                .when_some(self.pair_error.clone(), |c, e| c.child(div().text_sm().text_color(rgb(DANGER)).child(e)))
                .child(dpad_wrap(self.overlay_nav_idx == 0, Input::new(&self.pair_join_input).cleanable(true)))
                .child(
                    h_flex()
                        .gap_3()
                        .child(dpad_wrap(
                            self.overlay_nav_idx == 1,
                            Button::new("tv-pair-code-go").primary().disabled(self.pair_busy).label(if self.pair_busy { "Linking…" } else { "Link with Invite Code" }).on_click(cx.listener(|this, _, window, cx| {
                                this.submit_pair_join_invite(window, cx);
                            })),
                        ))
                        .child(dpad_wrap(
                            self.overlay_nav_idx == 2,
                            Button::new("tv-pair-phrase-go").ghost().disabled(self.pair_busy).label("Link with Recovery Phrase").on_click(cx.listener(|this, _, window, cx| {
                                this.submit_pair_join_phrase(window, cx);
                            })),
                        )),
                ),
        )
    }

    fn render_pair_approve_overlay(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let req = self.pair_status.pending_request.clone();
        let waiting = req.is_none();
        modal_shell(
            "Add Another Device",
            "Scan this QR code or enter the code on your phone or Mac.",
            740.,
            waiting && self.overlay_nav_idx == 0,
            cx.listener(|this, _, _, cx| {
                this.cancel_add_device(cx);
            }),
            v_flex()
                .gap_4()
                .when_some(self.pair_error.clone(), |c, e| c.child(div().text_sm().text_color(rgb(DANGER)).child(e)))
                .child(if let Some(pending) = req {
                    let req_id_a = pending.request_id.clone();
                    let req_id_d = pending.request_id.clone();
                    v_flex()
                        .p_4()
                        .gap_3()
                        .rounded(px(14.))
                        .bg(rgb(BG))
                        .border_1()
                        .border_color(rgb(BRAND))
                        .child(div().text_base().font_weight(FontWeight::BOLD).child(format!("Device requesting access: {}", pending.device_name)))
                        .child(div().text_2xl().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child(format!("Security Code: {}", pending.sas_code)))
                        .child(
                            h_flex()
                                .gap_3()
                                .child(dpad_wrap(
                                    self.overlay_nav_idx == 0,
                                    Button::new("tv-pair-approve").primary().disabled(self.pair_busy).label("Approve").on_click(cx.listener(move |this, _, _, cx| {
                                        this.approve_pairing(req_id_a.clone(), cx);
                                    })),
                                ))
                                .child(dpad_wrap(
                                    self.overlay_nav_idx == 1,
                                    Button::new("tv-pair-deny").ghost().disabled(self.pair_busy).label("Deny").on_click(cx.listener(move |this, _, _, cx| {
                                        this.deny_pairing(req_id_d.clone(), cx);
                                    })),
                                )),
                        )
                        .into_any_element()
                } else {
                    h_flex()
                        .gap_5()
                        .items_center()
                        .child(if self.pair_status.uri.is_empty() {
                            div().size(px(200.)).flex().items_center().justify_center().child(Spinner::new().large()).into_any_element()
                        } else {
                            qr_card(&self.pair_status.uri, 200.).into_any_element()
                        })
                        .child(
                            v_flex()
                                .gap_2()
                                .child(div().text_xl().font_weight(FontWeight::BOLD).child(self.pair_status.code.clone()))
                                .child(div().text_xs().text_color(rgb(DIM)).child("Waiting for device to connect…")),
                        )
                        .into_any_element()
                }),
        )
    }

    fn render_vault_overlay(&self, setup_mode: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        modal_shell(
            if setup_mode { "Set Up Vault Passphrase" } else { "Unlock Account Vault" },
            if setup_mode { "Protect account keys on this TV with a passphrase." } else { "Enter your vault passphrase to unlock Account Sync." },
            560.,
            false,
            cx.listener(|this, _, _, cx| {
                this.overlay = None;
                cx.notify();
            }),
            v_flex()
                .gap_3()
                .when_some(self.vault_error.clone(), |c, e| c.child(div().text_sm().text_color(rgb(DANGER)).child(e)))
                .child(dpad_wrap(self.overlay_nav_idx == 0, Input::new(&self.vault_pass_input).cleanable(true)))
                .child(
                    h_flex().child(dpad_wrap(
                        self.overlay_nav_idx == 1,
                        Button::new("tv-vault-go")
                            .primary()
                            .disabled(self.vault_busy)
                            .label(if setup_mode { "Set Passphrase" } else { "Unlock" })
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.submit_vault_passphrase(setup_mode, window, cx);
                            })),
                    )),
                ),
        )
    }

    fn render_album_overlay(&self, album_key: &str, cx: &mut Context<Self>) -> Stateful<Div> {
        let Some(album) = self.catalog.albums.iter().find(|a| a.key == album_key).cloned() else {
            return modal_shell("Album", "", 600., true, cx.listener(|this, _, _, cx| { this.overlay = None; cx.notify(); }), div().child("Album not found"));
        };
        let queue = TvTrackItem::from_album(&album);
        let q_all = queue.clone();
        modal_shell(
            &album.album,
            &format!("{} · {} tracks", album.artist, album.items.len()),
            740.,
            false,
            cx.listener(|this, _, _, cx| {
                this.overlay = None;
                cx.notify();
            }),
            v_flex()
                .gap_3()
                .child(
                    h_flex()
                        .gap_4()
                        .items_center()
                        .child(tv_album_sleeve(&album, 120.))
                        .child(dpad_wrap(
                            self.overlay_nav_idx == 0,
                            Button::new("tv-alb-play-all").primary().label("Play Album").on_click(cx.listener(move |this, _, _, cx| {
                                this.start_music_queue(q_all.clone(), 0, cx);
                            })),
                        )),
                )
                .children(queue.iter().enumerate().map(|(i, t)| {
                    let q_track = queue.clone();
                    let focused = self.overlay_nav_idx == i + 1;
                    h_flex()
                        .justify_between()
                        .items_center()
                        .p_2p5()
                        .rounded(px(10.))
                        .bg(rgb(BG))
                        .border_2()
                        .border_color(if focused { rgb(RING) } else { transparent_black().into() })
                        .child(div().text_sm().child(format!("{}. {}", t.track_no, t.title)))
                        .child(dpad_wrap(
                            focused,
                            Button::new(SharedString::from(format!("tv-alb-t-{i}"))).ghost().small().label("Play").on_click(cx.listener(move |this, _, _, cx| {
                                this.start_music_queue(q_track.clone(), i, cx);
                            })),
                        ))
                })),
        )
    }

    fn render_series_overlay(&self, tile_key: &str, cx: &mut Context<Self>) -> Stateful<Div> {
        let Some(tile) = self.catalog.series.iter().find(|v| v.key == tile_key).cloned() else {
            return modal_shell("Series", "", 600., true, cx.listener(|this, _, _, cx| { this.overlay = None; cx.notify(); }), div().child("Series not found"));
        };
        let tile_play = tile.clone();
        let tile_shuf = tile.clone();
        modal_shell(
            &tile.title,
            &tile.subtitle_line(format_bytes),
            760.,
            tile.items.is_empty(),
            cx.listener(|this, _, _, cx| {
                this.overlay = None;
                cx.notify();
            }),
            v_flex()
                .gap_3()
                .when(!tile.items.is_empty(), |col| {
                    col.child(
                        h_flex()
                            .gap_2()
                            .child(dpad_wrap(
                                self.overlay_nav_idx == 0,
                                Button::new("tv-lser-play-all").primary().small().label("Play Series").on_click(cx.listener(move |this, _, window, cx| {
                                    let (items, start_idx) = build_library_series_queue(&tile_play, None);
                                    if !items.is_empty() {
                                        this.overlay = None;
                                        this.start_video_queue(items, start_idx, false, tile_play.title.clone(), window, cx);
                                    }
                                })),
                            ))
                            .child(dpad_wrap(
                                self.overlay_nav_idx == 1,
                                Button::new("tv-lser-shuf").ghost().small().label("Shuffle").on_click(cx.listener(move |this, _, window, cx| {
                                    let (items, _) = build_library_series_queue(&tile_shuf, None);
                                    if !items.is_empty() {
                                        this.overlay = None;
                                        let lbl = format!("{} (Shuffled)", tile_shuf.title);
                                        this.start_video_queue(items, 0, true, lbl, window, cx);
                                    }
                                })),
                            )),
                    )
                })
                .children(tile.items.iter().enumerate().map(|(i, item)| {
                    let tile_ep = tile.clone();
                    let entry = item.entry.clone();
                    let queue_entry = item.entry.clone();
                    let focused = self.overlay_nav_idx == i + 2;
                    let ep_lbl = match (item.season, item.episode) {
                        (Some(s), Some(e)) => format!("S{s:02}E{e:02} · {}", item.entry.title),
                        _ => item.entry.title.clone(),
                    };
                    h_flex()
                        .justify_between()
                        .items_center()
                        .p_3()
                        .rounded(px(10.))
                        .bg(rgb(BG))
                        .border_2()
                        .border_color(if focused { rgb(RING) } else { transparent_black().into() })
                        .child(div().text_sm().truncate().child(ep_lbl))
                        .child(
                            h_flex()
                                .gap_2()
                                .child(dpad_wrap(
                                    focused,
                                    Button::new(SharedString::from(format!("tv-lser-{i}"))).primary().small().label("Play").on_click(cx.listener(move |this, _, window, cx| {
                                        let (items, start_idx) = build_library_series_queue(&tile_ep, Some(&entry));
                                        this.overlay = None;
                                        if !items.is_empty() {
                                            this.start_video_queue(items, start_idx, false, tile_ep.title.clone(), window, cx);
                                        } else {
                                            this.play_standalone_entry(entry.clone(), 0, None, window, cx);
                                        }
                                    })),
                                ))
                                .child(Button::new(SharedString::from(format!("tv-lser-q-{i}"))).ghost().small().label("Queue").on_click(cx.listener(move |this, _, _, cx| {
                                    this.enqueue_video_item(VideoQueueItem::from_entry(queue_entry.clone()), false, cx);
                                }))),
                        )
                })),
        )
    }

    fn render_video_queue_overlay(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let snap = self.video_queue_snapshot();
        let subtitle = if snap.shuffle {
            format!("{} · Shuffled · {} upcoming", if snap.label.is_empty() { "Up Next" } else { &snap.label }, snap.upcoming_count())
        } else {
            format!("{} · {} upcoming", if snap.label.is_empty() { "Up Next" } else { &snap.label }, snap.upcoming_count())
        };
        let has_upcoming = !snap.upcoming.is_empty();
        modal_shell(
            "Up Next",
            &subtitle,
            760.,
            !has_upcoming && self.overlay_nav_idx == 0,
            cx.listener(|this, _, _, cx| {
                this.overlay = None;
                cx.notify();
            }),
            v_flex()
                .gap_3()
                .when_some(snap.current, |col, cur| {
                    col.child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .p_3()
                            .rounded(px(12.))
                            .bg(hsla(142. / 360., 0.55, 0.25, 0.22))
                            .border_1()
                            .border_color(rgb(ACCENT))
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child("NOW PLAYING"))
                                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(cur.title))
                                    .when(!cur.subtitle.is_empty(), |c| c.child(div().text_xs().text_color(rgb(DIM)).child(cur.subtitle))),
                            ),
                    )
                })
                .when(has_upcoming, |col| {
                    col.child(
                        h_flex()
                            .gap_2()
                            .child(dpad_wrap(
                                self.overlay_nav_idx == 0,
                                Button::new("tv-vq-shuf").ghost().small().disabled(snap.upcoming.len() < 2).label("Shuffle Remaining").on_click(cx.listener(|this, _, _, cx| {
                                    this.shuffle_upcoming_video_queue(cx);
                                })),
                            ))
                            .child(dpad_wrap(
                                self.overlay_nav_idx == 1,
                                Button::new("tv-vq-clear").ghost().small().label("Clear Upcoming").on_click(cx.listener(|this, _, _, cx| {
                                    this.clear_upcoming_video_queue(cx);
                                })),
                            )),
                    )
                })
                .when(!has_upcoming, |col| {
                    col.child(div().text_sm().text_color(rgb(DIM)).child("No upcoming videos queued. Use Shuffle on a TV show or Queue on any video."))
                })
                .children(snap.upcoming.iter().enumerate().map(|(off, row)| {
                    let q_idx = row.index;
                    let focused = self.overlay_nav_idx == off + 2;
                    h_flex()
                        .justify_between()
                        .items_center()
                        .p_3()
                        .rounded(px(10.))
                        .bg(rgb(BG))
                        .border_2()
                        .border_color(if focused { rgb(RING) } else { transparent_black().into() })
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(format!("{}. {}", off + 1, row.title)))
                                .when(!row.subtitle.is_empty(), |c| c.child(div().text_xs().text_color(rgb(DIM)).truncate().child(row.subtitle.clone()))),
                        )
                        .child(
                            h_flex()
                                .gap_2()
                                .child(dpad_wrap(
                                    focused,
                                    Button::new(SharedString::from(format!("tv-vq-play-{off}"))).primary().small().label("Play").on_click(cx.listener(move |this, _, window, cx| {
                                        this.overlay = None;
                                        this.play_video_queue_index(q_idx, Some(0), window, cx);
                                    })),
                                ))
                                .child(Button::new(SharedString::from(format!("tv-vq-rm-{off}"))).ghost().small().label("Remove").on_click(cx.listener(move |this, _, _, cx| {
                                    this.remove_from_video_queue(q_idx, cx);
                                }))),
                        )
                })),
        )
    }
}
