//! Progressive-disclosure Settings: human-first Channels & Playback up front,
//! Advanced Network & Engine tucked quietly behind an expandable section.

#![forbid(unsafe_code)]

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::recovery_words::{WordsCard, state_text};
use peartube::settings::Settings;
use peartube::soundfont;
use peartube::worker::worker;
use serde_json::json;

use crate::api::{MetaSourceInfo, run_blocking};
use crate::app::{PearTube, Screen};
use crate::external_settings::ExternalSettingsState;
use crate::list::{column, format_bytes};
use crate::theme::{ACCENT, CARD, CARD_ELEVATED, DANGER, DIM, INK, WARN, card_surface, divider};

pub struct SettingsForm {
    tracker: Entity<InputState>,
    sources: Entity<TextareaState>,
    relays: Entity<TextareaState>,
    bootstrap: Entity<TextareaState>,
    slsk_user: Entity<InputState>,
    slsk_password: Entity<InputState>,
    slsk_password_set: bool,
    slsk_share: bool,
    slsk_uses_slsk_keys: bool,
    slsk_busy: bool,
    slsk_notice: Option<SharedString>,
    slsk_error: Option<SharedString>,
    meta_sources: Vec<MetaSourceInfo>,
    meta_input: Entity<InputState>,
    p2p_only_metadata: bool,
    seed_full_metadata: bool,
    meta_busy: bool,
    meta_notice: Option<SharedString>,
    meta_error: Option<SharedString>,
    pub external: ExternalSettingsState,
    lan: bool,
    pub private_routing: bool,
    cache_max_gb: u32,
    advanced_open: bool,
    relay_open: bool,
    relay_global_search: bool,
    relay_directory: bool,
    relay_replicate: bool,
    relay_rechunk: bool,
    relay_auto_mirror_meta: bool,
    relay_busy: bool,
    relay_notice: Option<SharedString>,
    relay_error: Option<SharedString>,
    error: Option<SharedString>,
    /// Closing Settings drops the form, and the words with it.
    pub(crate) recovery_words: WordsCard,
}

fn meta_info_from_saved(raw: &str) -> MetaSourceInfo {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let key = if let Some(rest) = lower.strip_prefix("peartube://meta/") {
        rest.split(['?', '#', '/']).next().unwrap_or("").to_string()
    } else if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        lower
    } else {
        trimmed.to_string()
    };
    let uri = if trimmed.to_ascii_lowercase().starts_with("peartube://meta/") {
        trimmed.to_string()
    } else if key.len() == 64 {
        format!("peartube://meta/{key}")
    } else {
        trimmed.to_string()
    };
    MetaSourceInfo {
        key,
        uri,
        alias: String::new(),
        writable: false,
        seed_full: false,
        active: true,
    }
}

fn saved_meta_uris(sources: &[MetaSourceInfo]) -> Vec<String> {
    sources
        .iter()
        .filter_map(|s| {
            let v = if !s.uri.trim().is_empty() {
                s.uri.trim()
            } else {
                s.key.trim()
            };
            (!v.is_empty()).then(|| v.to_string())
        })
        .collect()
}

impl SettingsForm {
    pub fn set_cache_max_gb(&mut self, gb: u32) {
        self.cache_max_gb = gb;
    }

    pub fn new(settings: &Settings, window: &mut Window, cx: &mut Context<PearTube>) -> Self {
        let advanced_open = !settings.relay_through.is_empty() || !settings.bootstrap.is_empty() || settings.private_routing;
        let meta_sources = settings.meta_sources.iter().map(|s| meta_info_from_saved(s)).collect();
        SettingsForm {
            tracker: cx.new(|cx| InputState::new(window, cx).placeholder("Paste a 64-character channel key or peartube://channel/…").default_value(settings.tracker.clone())),
            sources: cx.new(|cx| TextareaState::new(window, cx).rows(4).placeholder("One peartube://channel/… link per line").default_value(settings.format_sources())),
            relays: cx.new(|cx| TextareaState::new(window, cx).rows(2).default_value(settings.relay_through.join(", "))),
            bootstrap: cx.new(|cx| TextareaState::new(window, cx).rows(2).default_value(settings.bootstrap.join(", "))),
            slsk_user: cx.new(|cx| InputState::new(window, cx).placeholder("Soulseek username")),
            slsk_password: cx.new(|cx| InputState::new(window, cx).placeholder("Soulseek password")),
            slsk_password_set: false,
            slsk_share: false,
            slsk_uses_slsk_keys: false,
            slsk_busy: false,
            slsk_notice: None,
            slsk_error: None,
            meta_sources,
            meta_input: cx.new(|cx| InputState::new(window, cx).placeholder("Paste peartube://meta/… link or 64-hex key")),
            p2p_only_metadata: settings.p2p_only_metadata,
            seed_full_metadata: settings.seed_full_metadata,
            meta_busy: false,
            meta_notice: None,
            meta_error: None,
            external: ExternalSettingsState::new(window, cx),
            lan: settings.lan_discovery,
            private_routing: settings.private_routing,
            cache_max_gb: settings.cache_max_gb,
            advanced_open,
            relay_open: false,
            relay_global_search: false,
            relay_directory: false,
            relay_replicate: false,
            relay_rechunk: false,
            relay_auto_mirror_meta: false,
            relay_busy: false,
            relay_notice: None,
            relay_error: None,
            error: None,
            recovery_words: WordsCard::default(),
        }
    }
}

pub(crate) fn card_section(title: &'static str, subtitle: &'static str, body: impl IntoElement) -> Div {
    card_surface()
        .flex()
        .flex_col()
        .relative()
        .p_5()
        .gap_3p5()
        .rounded(px(16.))
        .shadow_md()
        .overflow_hidden()
        .child(crate::theme::specular_top_edge())
        .child(
            v_flex()
                .gap_0p5()
                .child(div().text_base().font_weight(FontWeight::SEMIBOLD).text_color(rgb(crate::theme::PEARL)).child(title))
                .child(div().text_xs().text_color(rgb(DIM)).child(subtitle)),
        )
        .child(body)
}

pub(crate) fn inline_error(error: SharedString) -> Div {
    div().text_sm().text_color(rgb(DANGER)).child(error)
}

impl PearTube {
    pub fn render_settings(&self, form: &SettingsForm, cx: &mut Context<Self>) -> impl IntoElement {
        let bank = &self.bank;
        let adv = form.advanced_open;
        let first_run = !self.settings.is_onboarded();

        v_flex()
            .size_full()
            .child(
                div().pt(px(36.)).border_b_1().border_color(divider()).child(
                    column().py_3p5().child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .min_h(px(32.))
                            .child(div().text_xl().font_weight(FontWeight::BOLD).child(if first_run { "Manual Setup" } else { "Settings" }))
                            .child(
                                Button::new("cancel")
                                    .ghost()
                                    .label(if first_run { "Back to Welcome" } else { "Close" })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if first_run {
                                            this.show_welcome(cx);
                                        } else {
                                            this.show_list(cx);
                                        }
                                    })),
                            ),
                    ),
                ),
            )
            .child(
                div().id("settings").flex_1().min_h_0().overflow_y_scrollbar().child(
                    column()
                        .py_6()
                        .gap_4()
                        .when_some(form.error.clone(), |this, error| this.child(inline_error(error)))
                        .when(!first_run, |this| this.child(self.render_account_devices_card(cx)))
                        .child(card_section(
                            "Channels & Account",
                            if first_run {
                                "Follow creator channels or connect a primary channel key. To link this Mac to your account, go Back to Welcome, choose Link to an existing device, then paste the invite code or pairing link."
                            } else {
                                "Follow creator channels or connect a primary channel key. To pair devices, use Account & Devices above."
                            },
                            v_flex()
                                .gap_3()
                                .child(
                                    v_flex()
                                        .gap_1()
                                        .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(rgb(DIM)).child("Primary Channel Key (optional)"))
                                        .child(Input::new(&form.tracker).cleanable(true)),
                                )
                                .child(
                                    v_flex()
                                        .gap_1()
                                        .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(rgb(DIM)).child("Followed Channels"))
                                        .child(Textarea::new(&form.sources)),
                                ),
                        ))
                        .when(!first_run || self.vault.configured, |this| {
                            let vault = &self.vault;
                            let busy = self.vault_busy;
                            let unknown = self.vault_unknown && !vault.configured;
                            let status_text = if unknown {
                                "PearTube cannot tell if your vault was saved. Quit PearTube and open it again.".to_string()
                            } else if !vault.configured {
                                "Not enabled — account keys are stored unencrypted on this Mac.".to_string()
                            } else if vault.locked {
                                if vault.pending_count > 0 {
                                    format!(
                                        "Locked (keys cleared from memory · {} sealed updates pending)",
                                        vault.pending_count
                                    )
                                } else {
                                    "Locked — secret keys are cleared from memory.".to_string()
                                }
                            } else {
                                let labels = vault
                                    .slots
                                    .iter()
                                    .map(|s| s.label.as_str())
                                    .filter(|l| !l.is_empty())
                                    .collect::<Vec<_>>()
                                    .join(", ");
                                if labels.is_empty() {
                                    "Unlocked — protected with Touch ID / macOS Keychain.".to_string()
                                } else {
                                    format!("Unlocked · {labels}")
                                }
                            };
                            let status_color = if !vault.configured {
                                DIM
                            } else if vault.locked {
                                WARN
                            } else {
                                ACCENT
                            };
                            this.child(card_section(
                                "Vault & Keychain Lock",
                                "Encrypts the account key that PearTube uses now. Touch ID or your Mac password unlocks it. Locking or quitting clears the key from memory.",
                                v_flex()
                                    .gap_3()
                                    .when_some(self.vault_error.clone(), |t, err| t.child(inline_error(err)))
                                    .child(div().text_xs().text_color(rgb(status_color)).child(status_text))
                                    .child(
                                        h_flex()
                                            .gap_2()
                                            .when(!vault.configured && !unknown, |t| {
                                                t.child(
                                                    Button::new("vault-enable-keychain")
                                                        .small()
                                                        .primary()
                                                        .disabled(busy)
                                                        .label(if busy {
                                                            "Encrypting…"
                                                        } else {
                                                            "Enable Touch ID / Keychain Lock"
                                                        })
                                                        .on_click(cx.listener(|this, _, window, cx| {
                                                            this.enable_keychain_vault(window, cx);
                                                        })),
                                                )
                                            })
                                            .when(vault.configured && vault.locked, |t| {
                                                t.child(
                                                    Button::new("vault-unlock-keychain")
                                                        .small()
                                                        .primary()
                                                        .disabled(busy)
                                                        .label(if busy {
                                                            "Unlocking…"
                                                        } else {
                                                            "Unlock with Touch ID / Keychain"
                                                        })
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.unlock_keychain_vault(cx);
                                                        })),
                                                )
                                            })
                                            .when(vault.configured && !vault.locked, |t| {
                                                t.child(
                                                    Button::new("vault-lock-now")
                                                        .ghost()
                                                        .small()
                                                        .disabled(busy)
                                                        .label(if busy { "Locking…" } else { "Lock Now" })
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.lock_vault_now(cx);
                                                        })),
                                                )
                                            }),
                                    )
                                    .children(self.render_recovery_words(&form.recovery_words, cx)),
                            ))
                        })
                        .when(!first_run, |this| {
                            let pip_bound = self.settings.pip_bound_to_app;
                            this.child(card_section(
                                "Playback & MIDI",
                                "Picture-in-Picture mini-player behavior and optional SoundFont 2 (.sf2) bank for MIDI tracks.",
                                v_flex()
                                    .gap_3()
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .justify_between()
                                            .gap_3()
                                            .child(
                                                v_flex()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .gap_0p5()
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(FontWeight::SEMIBOLD)
                                                            .text_color(rgb(INK))
                                                            .child("PiP Mini-Player"),
                                                    )
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .text_color(rgb(DIM))
                                                            .child(if pip_bound {
                                                                "Bound to app window (floating PiP contained inside PearTube)."
                                                            } else {
                                                                "Unbound (floating PiP moves freely across your desktop)."
                                                            }),
                                                    ),
                                            )
                                            .child(
                                                Button::new("toggle-pip-bound")
                                                    .small()
                                                    .icon(Icon::new(if pip_bound {
                                                        Lucide::LockOpen
                                                    } else {
                                                        Lucide::Lock
                                                    }))
                                                    .label(if pip_bound { "Unbind (Float)" } else { "Bind to App" })
                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                        this.toggle_pip_bound_to_app(window, cx);
                                                    })),
                                            ),
                                    )
                                    .child(div().w_full().h(px(1.)).bg(divider()))
                                    .child(
                                        v_flex()
                                            .gap_2()
                                            .when_some(bank.error.clone(), |t, err| t.child(inline_error(err)))
                                            .child(div().text_xs().text_color(rgb(DIM)).child(if bank.selected { "SoundFont installed." } else { "No SoundFont selected." }))
                                            .child(
                                                h_flex()
                                                    .gap_2()
                                                    .child(
                                                        Button::new("choose-soundfont")
                                                            .small()
                                                            .label(if bank.busy { "Importing…" } else { "Choose .sf2 File" })
                                                            .disabled(bank.busy)
                                                            .on_click(cx.listener(|this, _, _, cx| this.choose_soundfont(cx))),
                                                    )
                                                    .when(bank.selected, |t| {
                                                        t.child(
                                                            Button::new("remove-soundfont")
                                                                .ghost()
                                                                .small()
                                                                .label("Remove")
                                                                .disabled(bank.busy)
                                                                .on_click(cx.listener(|this, _, _, cx| this.clear_soundfont(cx))),
                                                        )
                                                    }),
                                            ),
                                    ),
                            ))
                        })
                        .when(!first_run, |this| {
                            this.child(card_section(
                                "Soulseek",
                                "Connect this Mac as its own independent Soulseek peer to search and save lossless albums.",
                                v_flex()
                                    .gap_3()
                                    .when_some(form.slsk_error.clone(), |t, err| t.child(inline_error(err)))
                                    .when_some(form.slsk_notice.clone(), |t, msg| {
                                        t.child(div().text_xs().text_color(rgb(ACCENT)).child(msg))
                                    })
                                    .child(
                                        v_flex()
                                            .gap_1()
                                            .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(rgb(DIM)).child("Username"))
                                            .child(Input::new(&form.slsk_user).cleanable(true)),
                                    )
                                    .child(
                                        v_flex()
                                            .gap_1()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(rgb(DIM))
                                                    .child(if form.slsk_password_set {
                                                        "Password (saved — leave blank to keep)"
                                                    } else {
                                                        "Password"
                                                    }),
                                            )
                                            .child(Input::new(&form.slsk_password).cleanable(true)),
                                    )
                                    .child(
                                        Checkbox::new("soulseek-share")
                                            .checked(form.slsk_share)
                                            .label("Share public music")
                                            .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                                if let Screen::Settings(f) = &mut this.screen {
                                                    f.slsk_share = *checked;
                                                    cx.notify();
                                                }
                                            })),
                                    )
                                    .child(
                                        h_flex().child(
                                            Button::new("save-soulseek-settings")
                                                .small()
                                                .primary()
                                                .disabled(form.slsk_busy)
                                                .label(if form.slsk_busy { "Saving…" } else { "Save Soulseek settings" })
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.save_soulseek_settings(window, cx);
                                                })),
                                        ),
                                    ),
                            ))
                        })
                        .when(!first_run, |this| this.child(self.render_meta_card(form, cx)))
                        .when(!first_run, |this| this.child(self.render_external_settings_card(form, cx)))
                        .child(card_section(
                            "Storage Contribution",
                            "How much playback cache this Mac keeps to help the network. Applies immediately; the film you are watching always keeps a window around the playhead.",
                            v_flex()
                                .gap_3()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(if form.cache_max_gb == 0 {
                                    "Unlimited".to_string()
                                } else {
                                    format!("{} GB on disk", form.cache_max_gb)
                                }))
                                .child(
                                    h_flex()
                                        .gap_2()
                                        .flex_wrap()
                                        .children([5u32, 10, 25, 50, 100, 0].into_iter().map(|gb| {
                                            let selected = form.cache_max_gb == gb;
                                            let btn = Button::new(SharedString::from(format!("cache-limit-{gb}")))
                                                .small()
                                                .label(if gb == 0 { "Unlimited".to_string() } else { format!("{gb} GB") });
                                            let btn = if selected { btn.primary() } else { btn.ghost() };
                                            btn.on_click(cx.listener(move |this, _, _, cx| this.set_cache_limit(gb, cx)))
                                        })),
                                )
                                .child(div().text_xs().text_color(rgb(DIM)).child(match (self.status.as_ref(), form.cache_max_gb) {
                                    (Some(s), 0) => format!("Using {} · unlimited", format_bytes(s.cached_bytes)),
                                    (Some(s), gb) => format!("Using {} of {} GB", format_bytes(s.cached_bytes), gb),
                                    (None, _) => "Usage appears once the node is up.".to_string(),
                                }))
                                .child(div().text_xs().text_color(rgb(DIM)).child(if form.cache_max_gb == 0 {
                                    "Currently unlimited: cached blocks are only freed when you do it by hand.".to_string()
                                } else {
                                    format!("At most {} GB of cached blocks; the least recently watched are freed first.", form.cache_max_gb)
                                })),
                        ))
                        .child(
                            v_flex()
                                .gap_2()
                                .child(
                                    h_flex().child(
                                        Button::new("toggle-advanced-settings")
                                            .ghost()
                                            .small()
                                            .icon(Icon::new(if adv { Lucide::ChevronDown } else { Lucide::ChevronRight }))
                                            .label("Advanced Network & Engine")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                if let Screen::Settings(f) = &mut this.screen {
                                                    f.advanced_open = !f.advanced_open;
                                                    cx.notify();
                                                }
                                            })),
                                    ),
                                )
                                .when(adv, |this| {
                                    this.child(
                                        v_flex()
                                            .p_5()
                                            .gap_4()
                                            .rounded(px(16.))
                                            .bg(rgb(CARD_ELEVATED))
                                            .child(
                                                Checkbox::new("lan")
                                                    .checked(form.lan)
                                                    .label("Local Wi-Fi Turbo (mDNS discovery)")
                                                    .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                                        if let Screen::Settings(form) = &mut this.screen {
                                                            form.lan = *checked;
                                                            cx.notify();
                                                        }
                                                    })),
                                            )
                                            .child(
                                                Checkbox::new("private-routing")
                                                    .checked(form.private_routing)
                                                    .label("2-Hop Private Guard Circuits")
                                                    .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                                        if let Screen::Settings(form) = &mut this.screen {
                                                            form.private_routing = *checked;
                                                            cx.notify();
                                                        }
                                                    })),
                                            )
                                            .child(
                                                v_flex()
                                                    .gap_1()
                                                    .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(rgb(DIM)).child("Blind Relays (optional)"))
                                                    .child(Textarea::new(&form.relays)),
                                            )
                                            .child(
                                                v_flex()
                                                    .gap_1()
                                                    .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(rgb(DIM)).child("Custom DHT Bootstrap (optional)"))
                                                    .child(Textarea::new(&form.bootstrap)),
                                            ),
                                    )
                                }),
                        )
                        .child(self.render_relay_advanced_card(form, cx))
                ),
            )
            .child(
                div().border_t_1().border_color(divider()).child(
                    column().py_3().child(
                        h_flex()
                            .justify_end()
                            .child(Button::new("save").primary().label(if first_run { "Connect & Open Cinema" } else { "Save Changes" }).on_click(cx.listener(|this, _, _, cx| this.save_settings(cx)))),
                    ),
                ),
            )
    }

    fn save_settings(&mut self, cx: &mut Context<Self>) {
        let require_channel = !self.settings.is_onboarded();
        let prev_sources = self.settings.sources.clone();
        let prev_meta = self.settings.meta_sources.clone();
        let Screen::Settings(form) = &mut self.screen else { return };
        let tracker = form.tracker.read(cx).value();
        let sources = form.sources.read(cx).value();
        let relay_through = form.relays.read(cx).value();
        let bootstrap = form.bootstrap.read(cx).value();
        let lan_discovery = form.lan;
        let private_routing = form.private_routing;
        let cache_max_gb = form.cache_max_gb;
        let meta_sources = saved_meta_uris(&form.meta_sources);
        let p2p_only_metadata = form.p2p_only_metadata;
        let seed_full_metadata = form.seed_full_metadata;

        let raw = json!({
            "tracker": tracker,
            "sources": sources,
            "relayThrough": relay_through,
            "bootstrap": bootstrap,
            "lanDiscovery": lan_discovery,
            "privateRouting": private_routing,
            "cacheMaxGb": cache_max_gb,
            "metaSources": meta_sources,
            "p2pOnlyMetadata": p2p_only_metadata,
            "seedFullMetadata": seed_full_metadata,
        });

        cx.spawn(async move |this, cx| {
            let normalized = match worker() {
                Ok(w) => w.normalize_settings(raw, require_channel).await,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                let vaulted = this.vault.configured;
                let saved = normalized.and_then(|mut new| {
                    new.onboarding_completed = true;
                    new.save_for_vault(vaulted).map(|()| new)
                });
                match saved {
                    Err(err) => {
                        if let Screen::Settings(form) = &mut this.screen {
                            form.error = Some(err.into());
                            cx.notify();
                        }
                    }
                    Ok(new) => {
                        this.push_settings_to_account(&prev_sources, &prev_meta, &new, cx);
                        let new_channel = !new.tracker.is_empty() && new.tracker != this.settings.tracker;
                        this.settings = new.clone();
                        this.status = None;
                        this.entries.clear();
                        this.catalog = crate::catalog::Catalog::default();
                        this.show_list(cx);
                        this.start_on(new, new_channel, cx);
                    }
                }
            });
        })
        .detach();
    }

    fn choose_soundfont(&mut self, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: false, prompt: Some("Choose".into()) });
        self.bank.busy = true;
        self.bank.error = None;
        self.bank.task = Some(cx.spawn(async move |this, cx| {
            let result = match picked.await {
                Ok(Ok(Some(paths))) => match paths.into_iter().next() {
                    Some(path) => soundfont::import(path).await,
                    None => Ok(()),
                },
                Ok(Err(err)) => Err(err.to_string()),
                Ok(Ok(None)) | Err(_) => Ok(()),
            };
            let _ = this.update(cx, |this, cx| {
                this.bank.busy = false;
                this.bank.error = result.err().map(Into::into);
                this.bank.selected = soundfont::path().is_some();
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn clear_soundfont(&mut self, cx: &mut Context<Self>) {
        self.bank.error = soundfont::clear().err().map(Into::into);
        self.bank.selected = soundfont::path().is_some();
        cx.notify();
    }

    /// The recovery words part of the vault card. `None` until the identity is loaded.
    fn render_recovery_words(&self, card: &WordsCard, cx: &mut Context<Self>) -> Option<Div> {
        let backup = self.identity.as_ref().map(|identity| identity.words_backup);
        let (text, can_show) = state_text(backup, self.vault.configured && self.vault.locked)?;
        let words: Vec<SharedString> =
            card.words().filter(|_| can_show).into_iter().flat_map(|words| words.iter()).map(|word| word.to_owned().into()).collect();
        Some(
            v_flex()
                .gap_3()
                .child(div().text_xs().text_color(rgb(DIM)).child(text))
                .when_some(card.message(), |t, message| t.child(inline_error(message.into())))
                .when(words.is_empty() && can_show, |t| {
                    t.child(
                        h_flex().child(
                            Button::new("recovery-words-show")
                                .small()
                                .disabled(card.busy())
                                .label("Show the 12 words")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.show_recovery_words(window, cx);
                                })),
                        ),
                    )
                })
                .when(!words.is_empty(), |t| {
                    t.children(words.chunks(3).enumerate().map(|(row, chunk)| {
                        h_flex().gap_2().children(chunk.iter().enumerate().map(|(col, word)| {
                            h_flex()
                                .flex_1()
                                .gap_1p5()
                                .px_2p5()
                                .py_1p5()
                                .rounded(px(8.))
                                .bg(rgb(CARD_ELEVATED))
                                .child(div().text_xs().text_color(rgb(DIM)).child(format!("{}.", row * 3 + col + 1)))
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(rgb(INK))
                                        .child(word.clone()),
                                )
                        }))
                    }))
                    .child(
                        h_flex().child(
                            Button::new("recovery-words-hide")
                                .small()
                                .label("Hide")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.hide_recovery_words();
                                    cx.notify();
                                })),
                        ),
                    )
                }),
        )
    }

    pub fn load_soulseek_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.get_soulseek_settings()).await;
            let Ok(Ok(slsk)) = res else {
                return;
            };
            let _ = this.update_in(cx, |this, window, cx| {
                if let Screen::Settings(form) = &mut this.screen {
                    if !slsk.user.is_empty() {
                        form.slsk_user
                            .update(cx, |inp, cx| inp.set_value(slsk.user.clone(), window, cx));
                    }
                    form.slsk_password_set = slsk.password_set;
                    form.slsk_share = slsk.share;
                    form.slsk_uses_slsk_keys = slsk.uses_slsk_keys;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn save_soulseek_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            if let Screen::Settings(form) = &mut self.screen {
                form.slsk_error = Some("Local engine is still starting — wait a moment and try again.".into());
                cx.notify();
            }
            return;
        };
        let (user, password, share, uses_legacy) = {
            let Screen::Settings(form) = &mut self.screen else {
                return;
            };
            let user = form.slsk_user.read(cx).value().trim().to_string();
            let raw_pass = form.slsk_password.read(cx).value().to_string();
            let password = if raw_pass.is_empty() && form.slsk_password_set {
                None
            } else {
                Some(raw_pass)
            };
            let share = form.slsk_share;
            let uses_legacy = form.slsk_uses_slsk_keys;
            form.slsk_busy = true;
            form.slsk_error = None;
            form.slsk_notice = None;
            (user, password, share, uses_legacy)
        };
        cx.notify();

        let sent_password = password.as_ref().is_some_and(|p| !p.is_empty());
        let sync_user = user.clone();
        let sync_pass = password.clone();
        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || {
                client.save_soulseek_settings(&user, password.as_deref(), share, uses_legacy)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                let mut saved_ok = false;
                if let Screen::Settings(form) = &mut this.screen {
                    form.slsk_busy = false;
                    match outcome {
                        Ok(updated) => {
                            saved_ok = true;
                            form.slsk_password_set = updated.password_set || sent_password;
                            form.slsk_share = updated.share;
                            form.slsk_uses_slsk_keys = updated.uses_slsk_keys;
                            form.slsk_password
                                .update(cx, |inp, cx| inp.set_value("", window, cx));
                            form.slsk_error = None;
                            form.slsk_notice = Some("Soulseek settings saved.".into());
                        }
                        Err(err) => {
                            form.slsk_error = Some(err.into());
                            form.slsk_notice = None;
                        }
                    }
                    cx.notify();
                }
                if saved_ok {
                    this.push_soulseek_to_account(sync_user, sync_pass, share, cx);
                }
            });
        })
        .detach();
    }

    fn render_meta_card(&self, form: &SettingsForm, cx: &mut Context<Self>) -> Div {
        let enforced_by_private = form.private_routing || self.settings.private_routing;
        let p2p_checked = form.p2p_only_metadata || enforced_by_private;
        let sources = form.meta_sources.clone();
        let busy = form.meta_busy;

        card_section(
            "P2P Metadata & Artwork",
            "Subscribe to peer-to-peer metadata catalogs for posters, backdrops, synopses, and search without clearnet trackers.",
            v_flex()
                .gap_3()
                .when_some(form.meta_error.clone(), |t, err| t.child(inline_error(err)))
                .when_some(form.meta_notice.clone(), |t, msg| {
                    t.child(div().text_xs().text_color(rgb(ACCENT)).child(msg))
                })
                .child(if sources.is_empty() {
                    div()
                        .text_xs()
                        .text_color(rgb(DIM))
                        .child("No P2P metadata sources configured.")
                        .into_any_element()
                } else {
                    v_flex()
                        .gap_2()
                        .children(sources.into_iter().enumerate().map(|(idx, src)| {
                            let label = if !src.alias.trim().is_empty() {
                                src.alias.clone()
                            } else {
                                format!("Catalog {}", idx + 1)
                            };
                            let display_uri = if !src.uri.is_empty() {
                                src.uri.clone()
                            } else {
                                format!("peartube://meta/{}", src.key)
                            };
                            let key_for_rm = src.key.clone();
                            h_flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .px_3()
                                .py_2()
                                .rounded(px(10.))
                                .bg(rgb(CARD))
                                .child(
                                    v_flex()
                                        .min_w_0()
                                        .flex_1()
                                        .gap_0p5()
                                        .child(div().text_xs().font_weight(FontWeight::MEDIUM).child(label))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(rgb(DIM))
                                                .truncate()
                                                .child(display_uri),
                                        ),
                                )
                                .child(
                                    Button::new(SharedString::from(format!("remove-meta-source-{idx}")))
                                        .ghost()
                                        .small()
                                        .disabled(busy)
                                        .label("Remove")
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.remove_meta_source(key_for_rm.clone(), window, cx);
                                        })),
                                )
                        }))
                        .into_any_element()
                })
                .child(
                    h_flex()
                        .gap_2()
                        .items_center()
                        .child(div().flex_1().child(Input::new(&form.meta_input).cleanable(true)))
                        .child(
                            Button::new("add-meta-source")
                                .small()
                                .primary()
                                .disabled(busy)
                                .label(if busy { "Working…" } else { "Add" })
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.add_meta_source(window, cx);
                                })),
                        ),
                )
                .child(
                    v_flex()
                        .gap_1()
                        .child(
                            Checkbox::new("p2p-only-metadata")
                                .checked(p2p_checked)
                                .disabled(enforced_by_private)
                                .label("P2P-only metadata")
                                .on_click(cx.listener(|this, checked: &bool, window, cx| {
                                    this.update_meta_toggles(Some(*checked), None, window, cx);
                                })),
                        )
                        .child(div().text_xs().text_color(rgb(DIM)).child(if enforced_by_private {
                            "Blocks all clearnet Cinemeta and Metahub lookups. Automatically enforced while 2-Hop Private Guard Circuits are enabled."
                        } else {
                            "Blocks all clearnet Cinemeta, Metahub, and external metadata lookups. Also enforced automatically under Private Routing."
                        })),
                )
                .child(
                    v_flex()
                        .gap_1()
                        .child(
                            Checkbox::new("seed-full-metadata")
                                .checked(form.seed_full_metadata)
                                .label("Seed full metadata catalog")
                                .on_click(cx.listener(|this, checked: &bool, window, cx| {
                                    this.update_meta_toggles(None, Some(*checked), window, cx);
                                })),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(DIM))
                                .child("Opt in to mirror full metadata and artwork shards for your subscribed catalogs."),
                        ),
                ),
        )
    }

    pub fn load_meta_sources(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.refresh_meta_sources(cx);
    }

    pub fn refresh_meta_sources(&mut self, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.meta_sources()).await;
            let Ok(Ok(state)) = res else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if let Screen::Settings(form) = &mut this.screen {
                    form.meta_sources = state.sources;
                    if !this.settings.private_routing {
                        form.p2p_only_metadata = state.p2p_only_metadata;
                    }
                    form.seed_full_metadata = state.seed_full_metadata;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn add_meta_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            if let Screen::Settings(form) = &mut self.screen {
                form.meta_error = Some("Local engine is still starting — wait a moment and try again.".into());
                cx.notify();
            }
            return;
        };
        let (raw, seed_full) = {
            let Screen::Settings(form) = &mut self.screen else {
                return;
            };
            let raw = form.meta_input.read(cx).value().trim().to_string();
            if raw.is_empty() {
                form.meta_error = Some("Enter a peartube://meta/… link or 64-hex key.".into());
                form.meta_notice = None;
                cx.notify();
                return;
            }
            form.meta_busy = true;
            form.meta_error = None;
            form.meta_notice = None;
            (raw, form.seed_full_metadata)
        };
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.add_meta_source(&raw, "", seed_full)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                if let Screen::Settings(form) = &mut this.screen {
                    form.meta_busy = false;
                    match outcome {
                        Ok(state) => {
                            form.meta_sources = state.sources.clone();
                            form.seed_full_metadata = state.seed_full_metadata;
                            if !this.settings.private_routing {
                                form.p2p_only_metadata = state.p2p_only_metadata;
                            }
                            form.meta_input
                                .update(cx, |inp, cx| inp.set_value("", window, cx));
                            form.meta_error = None;
                            form.meta_notice = Some("Metadata source added.".into());
                            let prev_meta = this.settings.meta_sources.clone();
                            this.settings.meta_sources = saved_meta_uris(&state.sources);
                            this.settings.seed_full_metadata = state.seed_full_metadata;
                            if let Err(err) = this.settings.save_for_vault(this.vault.configured) {
                                form.meta_error = Some(err.into());
                            }
                            this.push_meta_sources_to_account(&prev_meta, &this.settings.meta_sources, cx);
                            this.clear_failed_thumbs_and_prefetch(cx);
                        }
                        Err(err) => {
                            form.meta_error = Some(err.into());
                            form.meta_notice = None;
                        }
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn remove_meta_source(&mut self, key: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            if let Screen::Settings(form) = &mut self.screen {
                form.meta_error = Some("Local engine is still starting — wait a moment and try again.".into());
                cx.notify();
            }
            return;
        };
        if let Screen::Settings(form) = &mut self.screen {
            form.meta_busy = true;
            form.meta_error = None;
            form.meta_notice = None;
        }
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.remove_meta_source(&key)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, _window, cx| {
                if let Screen::Settings(form) = &mut this.screen {
                    form.meta_busy = false;
                    match outcome {
                        Ok(state) => {
                            form.meta_sources = state.sources.clone();
                            form.meta_error = None;
                            form.meta_notice = Some("Metadata source removed.".into());
                            let prev_meta = this.settings.meta_sources.clone();
                            this.settings.meta_sources = saved_meta_uris(&state.sources);
                            if let Err(err) = this.settings.save_for_vault(this.vault.configured) {
                                form.meta_error = Some(err.into());
                            }
                            this.push_meta_sources_to_account(&prev_meta, &this.settings.meta_sources, cx);
                        }
                        Err(err) => {
                            form.meta_error = Some(err.into());
                            form.meta_notice = None;
                        }
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn update_meta_toggles(
        &mut self,
        p2p_only: Option<bool>,
        seed_full: Option<bool>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Screen::Settings(form) = &mut self.screen {
            if let Some(p) = p2p_only {
                form.p2p_only_metadata = p;
                self.settings.p2p_only_metadata = p;
            }
            if let Some(s) = seed_full {
                form.seed_full_metadata = s;
                self.settings.seed_full_metadata = s;
            }
            form.meta_error = None;
            form.meta_notice = None;
            if let Err(err) = self.settings.save_for_vault(self.vault.configured) {
                form.meta_error = Some(err.into());
            }
        }
        if p2p_only == Some(false) {
            self.clear_failed_thumbs_and_prefetch(cx);
        }
        cx.notify();

        let Some(client) = self.api_client() else {
            return;
        };
        if let Screen::Settings(form) = &mut self.screen {
            form.meta_busy = true;
        }
        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.set_meta_toggles(p2p_only, seed_full)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, _window, cx| {
                if let Screen::Settings(form) = &mut this.screen {
                    form.meta_busy = false;
                    match outcome {
                        Ok(state) => {
                            form.meta_sources = state.sources.clone();
                            form.seed_full_metadata = state.seed_full_metadata;
                            if !this.settings.private_routing {
                                form.p2p_only_metadata = state.p2p_only_metadata;
                            }
                            this.settings.meta_sources = saved_meta_uris(&state.sources);
                            this.settings.seed_full_metadata = state.seed_full_metadata;
                            if !this.settings.private_routing {
                                this.settings.p2p_only_metadata = state.p2p_only_metadata;
                            }
                            if let Err(err) = this.settings.save_for_vault(this.vault.configured) {
                                form.meta_error = Some(err.into());
                            } else {
                                form.meta_notice = Some("Metadata settings saved.".into());
                            }
                        }
                        Err(err) => {
                            form.meta_error = Some(err.into());
                            form.meta_notice = None;
                        }
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn render_relay_advanced_card(&self, form: &SettingsForm, cx: &mut Context<Self>) -> Div {
        let open = form.relay_open;
        v_flex()
            .gap_2()
            .child(
                h_flex().child(
                    Button::new("toggle-relay-advanced")
                        .ghost()
                        .small()
                        .icon(Icon::new(if open { Lucide::ChevronDown } else { Lucide::ChevronRight }))
                        .label("Relay & Advanced Mode")
                        .on_click(cx.listener(|this, _, window, cx| {
                            let mut should_load = false;
                            if let Screen::Settings(f) = &mut this.screen {
                                f.relay_open = !f.relay_open;
                                should_load = f.relay_open;
                            }
                            if should_load {
                                this.load_relay_settings(window, cx);
                            }
                            cx.notify();
                        })),
                ),
            )
            .when(open, |this| {
                this.child(
                    v_flex()
                        .p_5()
                        .gap_3()
                        .rounded(px(16.))
                        .bg(rgb(CARD_ELEVATED))
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(DIM))
                                .child("Every PearTube device runs the same core node and can act as a full relay. Turn on only what you want this Mac to serve."),
                        )
                        .child(
                            Checkbox::new("relay-global-search")
                                .checked(form.relay_global_search)
                                .label("Answer global searches from other relays")
                                .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                    if let Screen::Settings(f) = &mut this.screen {
                                        f.relay_global_search = *checked;
                                        cx.notify();
                                    }
                                })),
                        )
                        .child(
                            Checkbox::new("relay-directory")
                                .checked(form.relay_directory)
                                .label("List followed channels in public directory")
                                .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                    if let Screen::Settings(f) = &mut this.screen {
                                        f.relay_directory = *checked;
                                        cx.notify();
                                    }
                                })),
                        )
                        .child(
                            Checkbox::new("relay-replicate")
                                .checked(form.relay_replicate)
                                .label("Mirror & replicate followed channels in background")
                                .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                    if let Screen::Settings(f) = &mut this.screen {
                                        f.relay_replicate = *checked;
                                        cx.notify();
                                    }
                                })),
                        )
                        .child(
                            Checkbox::new("relay-auto-mirror-meta")
                                .checked(form.relay_auto_mirror_meta)
                                .label("Auto-mirror library metadata to P2P channel")
                                .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                    if let Screen::Settings(f) = &mut this.screen {
                                        f.relay_auto_mirror_meta = *checked;
                                        cx.notify();
                                    }
                                })),
                        )
                        .child(
                            Checkbox::new("relay-rechunk")
                                .checked(form.relay_rechunk)
                                .label("Auto-rechunk legacy blobs into 512 KiB cores")
                                .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                    if let Screen::Settings(f) = &mut this.screen {
                                        f.relay_rechunk = *checked;
                                        cx.notify();
                                    }
                                })),
                        )
                        .when_some(form.relay_notice.clone(), |el, msg| {
                            el.child(div().text_xs().text_color(rgb(ACCENT)).child(msg))
                        })
                        .when_some(form.relay_error.clone(), |el, err| {
                            el.child(div().text_xs().text_color(rgb(DANGER)).child(err))
                        })
                        .child(
                            h_flex().pt_1().child(
                                Button::new("relay-advanced-save")
                                    .primary()
                                    .small()
                                    .disabled(form.relay_busy)
                                    .label(if form.relay_busy { "Applying…" } else { "Apply Relay Settings" })
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.save_relay_settings(window, cx);
                                    })),
                            ),
                        ),
                )
            })
    }

    pub fn load_relay_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.get_relay_settings()).await;
            let Ok(Ok(relay)) = res else {
                return;
            };
            let _ = this.update_in(cx, |this, _window, cx| {
                if let Screen::Settings(form) = &mut this.screen {
                    form.relay_global_search = relay.global_search;
                    form.relay_directory = relay.directory;
                    form.relay_replicate = relay.replicate;
                    form.relay_rechunk = relay.rechunk;
                    form.relay_auto_mirror_meta = relay.auto_mirror_metadata;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn save_relay_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            if let Screen::Settings(form) = &mut self.screen {
                form.relay_error = Some("Local engine is still starting — wait a moment and try again.".into());
                cx.notify();
            }
            return;
        };
        let patch = {
            let Screen::Settings(form) = &mut self.screen else {
                return;
            };
            form.relay_busy = true;
            form.relay_error = None;
            form.relay_notice = None;
            json!({
                "globalSearch": form.relay_global_search,
                "directory": form.relay_directory,
                "replicate": form.relay_replicate,
                "rechunk": form.relay_rechunk,
                "autoMirrorMetadata": form.relay_auto_mirror_meta
            })
        };
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.save_relay_settings(&patch)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, _window, cx| {
                if let Screen::Settings(form) = &mut this.screen {
                    form.relay_busy = false;
                    match outcome {
                        Ok(updated) => {
                            form.relay_global_search = updated.global_search;
                            form.relay_directory = updated.directory;
                            form.relay_replicate = updated.replicate;
                            form.relay_rechunk = updated.rechunk;
                            form.relay_auto_mirror_meta = updated.auto_mirror_metadata;
                            form.relay_error = None;
                            form.relay_notice = Some(if updated.restart_needed.is_empty() {
                                "Relay settings applied live.".into()
                            } else {
                                format!("Saved. Reconnect required for: {}.", updated.restart_needed.join(", ")).into()
                            });
                        }
                        Err(err) => {
                            form.relay_error = Some(err.into());
                            form.relay_notice = None;
                        }
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }
}
