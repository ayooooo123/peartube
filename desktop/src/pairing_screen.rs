//! Keet-style First-Run Welcome screen, Account & Devices pairing controls
//! (QR invite, copyable short code, 4-digit SAS verification & inline Approve/Deny),
//! and smart local-channel migration prompt.

#![forbid(unsafe_code)]

use std::time::{SystemTime, UNIX_EPOCH};

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::Input;
use gpui_kit::component::{Disableable as _, Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::{PairPendingRequest, PairStatus};

use crate::app::{PearTube, PendingLocalMigration, WelcomeMode};
use crate::qr::qr_card;
use crate::theme::{ACCENT, BG, BRAND, CARD, CARD_ELEVATED, DANGER, DIM, INK, WARN};

fn format_sas(code: &str) -> String {
    let trimmed = code.trim();
    if trimmed.is_empty() {
        return "----".to_string();
    }
    trimmed
        .chars()
        .map(|c| c.to_string())
        .collect::<Vec<_>>()
        .join(" ")
}

fn format_remaining_ttl(expires_at_ms: u64) -> String {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if expires_at_ms <= now_ms {
        return "Expiring…".to_string();
    }
    let rem_secs = (expires_at_ms - now_ms).div_ceil(1000);
    let mins = rem_secs / 60;
    let secs = rem_secs % 60;
    if mins > 0 {
        format!("Expires in {mins}m {secs:02}s")
    } else {
        format!("Expires in {secs}s")
    }
}

fn short_hex(key: &str) -> String {
    if key.len() <= 14 {
        key.to_string()
    } else {
        format!("{}…{}", &key[..8], &key[key.len() - 4..])
    }
}

/// Reusable 4-digit SAS verification banner for a joining candidate device.
fn render_joining_sas_card(sas_code: &str) -> Div {
    v_flex()
        .gap_2()
        .p_4()
        .rounded(px(14.))
        .bg(rgb(CARD_ELEVATED))
        .border_1()
        .border_color(rgb(BRAND))
        .child(
            div()
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(ACCENT))
                .child("VERIFY CHECK CODE"),
        )
        .child(
            div()
                .text_3xl()
                .font_weight(FontWeight::BOLD)
                .text_color(rgb(INK))
                .child(format_sas(sas_code)),
        )
        .child(
            div()
                .text_xs()
                .text_color(rgb(DIM))
                .child("Confirm this 4-digit code matches the code on your existing device, then click Approve there."),
        )
}

/// Reusable inline "Approve <Device>?" card shown on the Inviter once a candidate connects.
pub fn render_pending_approval_card(
    req: &PairPendingRequest,
    busy: bool,
    id_prefix: &'static str,
    cx: &mut Context<PearTube>,
) -> Div {
    let approve_id = req.request_id.clone();
    let deny_id = req.request_id.clone();
    let is_zero_key = |k: &str| k.is_empty() || k.bytes().all(|b| b == b'0');
    let fp = if !is_zero_key(&req.channel_writer_key) {
        format!("Device key {}", short_hex(&req.channel_writer_key))
    } else if !is_zero_key(&req.peer_key) {
        format!("Device ID {}", short_hex(&req.peer_key))
    } else {
        String::new()
    };

    v_flex()
        .gap_3()
        .p_4()
        .rounded(px(14.))
        .bg(rgb(CARD_ELEVATED))
        .border_1()
        .border_color(rgb(ACCENT))
        .child(
            h_flex()
                .justify_between()
                .items_center()
                .gap_3()
                .child(
                    v_flex()
                        .gap_0p5()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(ACCENT))
                                .child("DEVICE REQUESTING ACCESS"),
                        )
                        .child(
                            div()
                                .text_base()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(INK))
                                .child(format!("Approve {}?", req.device_name)),
                        )
                        .when(!fp.is_empty(), |t| {
                            t.child(div().text_xs().text_color(rgb(DIM)).child(fp))
                        }),
                )
                .child(
                    v_flex()
                        .items_end()
                        .gap_0p5()
                        .child(div().text_xs().text_color(rgb(DIM)).child("Check code"))
                        .child(
                            div()
                                .px_3()
                                .py_1p5()
                                .rounded(px(10.))
                                .bg(rgb(BG))
                                .border_1()
                                .border_color(rgb(BRAND))
                                .text_xl()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(INK))
                                .child(format_sas(&req.sas_code)),
                        ),
                ),
        )
        .child(
            div()
                .text_xs()
                .text_color(rgb(DIM))
                .child("Only approve if the 4-digit check code matches the new device."),
        )
        .child(
            h_flex()
                .gap_2()
                .child(
                    Button::new(SharedString::from(format!("{id_prefix}-approve")))
                        .small()
                        .primary()
                        .disabled(busy)
                        .icon(Icon::new(Lucide::Check))
                        .label(if busy { "Approving…" } else { "Approve" })
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.approve_pairing_request(approve_id.clone(), cx);
                        })),
                )
                .child(
                    Button::new(SharedString::from(format!("{id_prefix}-deny")))
                        .small()
                        .ghost()
                        .disabled(busy)
                        .icon(Icon::new(Lucide::X))
                        .label("Deny")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.deny_pairing_request(deny_id.clone(), cx);
                        })),
                ),
        )
}

impl PearTube {
    /// Keet-style First-Run Welcome screen shown on fresh installs.
    pub fn render_welcome(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let body = match self.welcome_mode {
            WelcomeMode::Choice => self.render_welcome_choice(cx),
            WelcomeMode::ShowRecoveryPhrase => self.render_welcome_show_phrase(cx),
            WelcomeMode::LinkDevice => self.render_welcome_link_device(cx),
            WelcomeMode::RecoveryPhrase => self.render_welcome_recovery_phrase(cx),
        };

        v_flex()
            .size_full()
            .bg(rgb(BG))
            .items_center()
            .justify_center()
            .p_6()
            .child(
                v_flex()
                    .relative()
                    .w_full()
                    .max_w(px(560.))
                    .p_7()
                    .gap_5()
                    .rounded(px(22.))
                    .bg(crate::theme::GLASS_PANEL_BG)
                    .shadow_2xl()
                    .overflow_hidden()
                    .child(crate::theme::specular_top_edge())
                    .child(
                        v_flex()
                            .gap_1p5()
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_2()
                                    .child(crate::theme::status_led(crate::theme::BRAND_HOVER))
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(rgb(crate::theme::BRAND_HOVER))
                                            .child("PEARTUBE"),
                                    ),
                            )
                            .child(
                                div()
                                    .text_2xl()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(crate::theme::PEARL))
                                    .child("Welcome to PearTube"),
                            )
                            .child(
                                div()
                                    .text_sm()
                                    .text_color(rgb(DIM))
                                    .child("Private peer-to-peer music & cinema synced directly across your devices."),
                            ),
                    )
                    .child(body),
            )
    }

    fn render_welcome_choice(&self, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_3()
            .when_some(self.pair_error.clone(), |t, err| {
                t.child(div().text_xs().text_color(rgb(DANGER)).child(err))
            })
            .child(
                v_flex()
                    .p_4()
                    .gap_2p5()
                    .rounded(px(14.))
                    .bg(rgb(CARD_ELEVATED))
                    .child(
                        v_flex()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Start a new channel"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("Create a fresh personal channel and encrypted account vault on this Mac."),
                            ),
                    )
                    .when(self.onboarding_has_channel, |t| {
                        t.child(div().text_xs().child(peartube::settings::DEVICE_HAS_CHANNEL)).child(
                            h_flex()
                                .gap_2()
                                .child(
                                    Button::new("welcome-continue")
                                        .primary()
                                        .disabled(self.pair_busy)
                                        .label("Continue with this channel")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.continue_with_saved_channel(cx);
                                        })),
                                )
                                .child(
                                    Button::new("welcome-replace")
                                        .disabled(self.pair_busy)
                                        .label("Make a new channel instead")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.begin_new_channel_onboarding(true, cx);
                                        })),
                                ),
                        )
                    })
                    .when(!self.onboarding_has_channel, |t| t.child(
                        h_flex().child(
                            Button::new("welcome-start-new")
                                .primary()
                                .disabled(self.pair_busy)
                                .icon(Icon::new(Lucide::Sparkles))
                                .label(if self.pair_busy {
                                    "Generating recovery phrase…"
                                } else {
                                    "Start a new channel"
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.begin_new_channel_onboarding(false, cx);
                                })),
                        ),
                    )),
            )
            .child(
                v_flex()
                    .p_4()
                    .gap_2p5()
                    .rounded(px(14.))
                    .bg(rgb(CARD_ELEVATED))
                    .child(
                        v_flex()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Link to an existing device"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("Join your existing PearTube account with a one-time invite code — no 12-word phrase needed."),
                            ),
                    )
                    .child(
                        h_flex().child(
                            Button::new("welcome-link-existing")
                                .icon(Icon::new(Lucide::QrCode))
                                .label("Link to an existing device")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.welcome_mode = WelcomeMode::LinkDevice;
                                    this.pair_error = None;
                                    window.focus(&this.pair_code_input.read(cx).focus_handle(cx), cx);
                                    cx.notify();
                                })),
                        ),
                    ),
            )
            .child(
                h_flex()
                    .justify_end()
                    .pt_1()
                    .child(
                        Button::new("welcome-open-manual-settings")
                            .ghost()
                            .small()
                            .label("Advanced manual setup…")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.open_settings(window, cx);
                            })),
                    ),
            )
    }

    fn render_welcome_show_phrase(&self, cx: &mut Context<Self>) -> Div {
        let words: Vec<String> = self
            .onboarding_phrase
            .as_ref()
            .map(|d| d.mnemonic.split_whitespace().map(String::from).collect())
            .unwrap_or_default();
        let copy_phrase = self
            .onboarding_phrase
            .as_ref()
            .map(|d| d.mnemonic.clone())
            .unwrap_or_default();
        let confirmed = self.onboarding_phrase_confirmed;
        let busy = self.pair_busy || self.vault_busy;

        v_flex()
            .gap_3p5()
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Button::new("welcome-show-phrase-back")
                            .ghost()
                            .small()
                            .icon(Icon::new(Lucide::ChevronLeft))
                            .label("Back")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.cancel_new_channel_onboarding(cx);
                            })),
                    )
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(WARN))
                            .child("SHOWN ONCE ONLY"),
                    ),
            )
            .child(
                v_flex()
                    .gap_1()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .child("Write down your 12-word recovery phrase"),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .child("This phrase is shown once now and never stored by PearTube. Only its derived key is saved in your encrypted macOS Keychain vault. If you lose all your devices, these 12 words are the only way to recover your channel."),
                    ),
            )
            .when_some(self.pair_error.clone(), |t, err| {
                t.child(div().text_xs().text_color(rgb(DANGER)).child(err))
            })
            .child(
                v_flex()
                    .gap_2()
                    .p_3p5()
                    .rounded(px(14.))
                    .bg(rgb(BG))
                    .children(words.chunks(3).enumerate().map(|(row_idx, chunk)| {
                        h_flex().gap_2().children(chunk.iter().enumerate().map(|(col_idx, word)| {
                            let n = row_idx * 3 + col_idx + 1;
                            h_flex()
                                .flex_1()
                                .gap_1p5()
                                .px_2p5()
                                .py_1p5()
                                .rounded(px(8.))
                                .bg(rgb(CARD_ELEVATED))
                                .child(div().text_xs().text_color(rgb(DIM)).child(format!("{n}.")))
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(rgb(INK))
                                        .child(word.clone()),
                                )
                        }))
                    })),
            )
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("welcome-copy-once-phrase")
                            .ghost()
                            .small()
                            .disabled(copy_phrase.is_empty() || busy)
                            .icon(Icon::new(Lucide::Copy))
                            .label("Copy phrase")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.write_to_clipboard(ClipboardItem::new_string(copy_phrase.clone()));
                                this.show_notice("Copied 12-word recovery phrase — save it offline now.".into(), cx);
                            })),
                    )
                    .child(
                        Checkbox::new("welcome-confirm-saved-phrase")
                            .checked(confirmed)
                            .disabled(busy)
                            .label("I wrote down these 12 words")
                            .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                this.onboarding_phrase_confirmed = *checked;
                                cx.notify();
                            })),
                    ),
            )
            .child(
                h_flex().justify_end().child(
                    Button::new("welcome-confirm-create-channel")
                        .primary()
                        .disabled(!confirmed || busy || words.len() < 12)
                        .label(if busy {
                            "Creating & securing vault…"
                        } else {
                            "Create Channel & Enable Touch ID"
                        })
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.confirm_new_channel_phrase(window, cx);
                        })),
                ),
            )
    }

    /// Full-screen opaque lock gate covering the entire app whenever the Keychain vault is locked.
    /// Background audio / cast playback continues smoothly behind this surface.
    pub fn render_vault_lock_gate(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let busy = self.vault_busy;
        let pending = self.vault.pending_count;
        let playing_music = self.music_queue.current().is_some() && self.music_is_playing();
        let casting = self.cast.session.is_some();

        v_flex()
            .id("vault-lock-gate")
            .size_full()
            .bg(rgb(BG))
            .text_color(rgb(INK))
            .items_center()
            .justify_center()
            .p_6()
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(440.))
                    .p_7()
                    .gap_5()
                    .items_center()
                    .rounded(px(22.))
                    .bg(rgb(CARD_ELEVATED))
                    .child(
                        div()
                            .w(px(56.))
                            .h(px(56.))
                            .rounded(px(16.))
                            .bg(rgb(CARD))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(Icon::new(Lucide::Lock).size(px(24.)).text_color(rgb(BRAND))),
                    )
                    .child(
                        v_flex()
                            .gap_1p5()
                            .items_center()
                            .child(
                                div()
                                    .text_xl()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(INK))
                                    .child("PearTube is locked"),
                            )
                            .child(
                                div()
                                    .text_sm()
                                    .text_color(rgb(DIM))
                                    .text_center()
                                    .child("Your master account key and encrypted Private Account Sync are cleared from memory."),
                            ),
                    )
                    .when(pending > 0, |card| {
                        card.child(
                            div()
                                .px_3()
                                .py_1p5()
                                .rounded(px(10.))
                                .bg(rgb(BG))
                                .text_xs()
                                .text_color(rgb(ACCENT))
                                .child(format!(
                                    "{pending} sealed update{} queued — will apply on unlock",
                                    if pending == 1 { "" } else { "s" }
                                )),
                        )
                    })
                    .when(playing_music || casting, |card| {
                        let note = if playing_music && casting {
                            "Background audio & TV cast continue while locked."
                        } else if playing_music {
                            "Background audio continues while locked."
                        } else {
                            "TV cast continues while locked."
                        };
                        card.child(div().text_xs().text_color(rgb(DIM)).child(note))
                    })
                    .when_some(self.vault_error.clone(), |card, err| {
                        card.child(
                            div()
                                .w_full()
                                .px_3()
                                .py_2()
                                .rounded(px(10.))
                                .bg(rgb(0x2d1216))
                                .border_1()
                                .border_color(rgb(0x6b1d26))
                                .text_xs()
                                .text_color(rgb(0xfca5a5))
                                .child(err),
                        )
                    })
                    .child(
                        Button::new("vault-gate-unlock")
                            .primary()
                            .disabled(busy)
                            .icon(Icon::new(Lucide::LockOpen))
                            .label(if busy {
                                "Waiting for Touch ID / Password…"
                            } else {
                                "Unlock with Touch ID / Password"
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.unlock_keychain_vault(cx);
                            })),
                    ),
            )
    }

    fn render_welcome_link_device(&self, cx: &mut Context<Self>) -> Div {
        let joining = self.pair_status.joining.clone();
        v_flex()
            .gap_3p5()
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Button::new("welcome-link-back")
                            .ghost()
                            .small()
                            .icon(Icon::new(Lucide::ChevronLeft))
                            .label("Back")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.pair_busy = false;
                                this.pair_status.joining = None;
                                this.welcome_mode = WelcomeMode::Choice;
                                this.pair_error = None;
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(DIM))
                            .child("LINK EXISTING DEVICE"),
                    ),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(rgb(DIM))
                    .child("On your existing device, open Settings → Account & Devices → Add a device, then paste the invite code or peartube://pair/ link below."),
            )
            .when_some(self.pair_error.clone(), |t, err| {
                t.child(div().text_xs().text_color(rgb(DANGER)).child(err))
            })
            .child(Input::new(&self.pair_code_input).cleanable(true))
            .when_some(joining, |t, j| t.child(render_joining_sas_card(&j.sas_code)))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("welcome-use-mnemonic-fallback")
                            .ghost()
                            .small()
                            .label("Use 12-word recovery phrase")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.welcome_mode = WelcomeMode::RecoveryPhrase;
                                this.pair_error = None;
                                window.focus(&this.recovery_phrase_input.read(cx).focus_handle(cx), cx);
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new("welcome-pair-join-submit")
                            .primary()
                            .disabled(self.pair_busy)
                            .label(if self.pair_busy { "Connecting…" } else { "Link Device" })
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.submit_pair_join(window, cx);
                            })),
                    ),
            )
    }

    fn render_welcome_recovery_phrase(&self, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_3p5()
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Button::new("welcome-phrase-back")
                            .ghost()
                            .small()
                            .icon(Icon::new(Lucide::ChevronLeft))
                            .label("Back to Invite Code")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.pair_busy = false;
                                this.welcome_mode = WelcomeMode::LinkDevice;
                                this.pair_error = None;
                                window.focus(&this.pair_code_input.read(cx).focus_handle(cx), cx);
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(DIM))
                            .child("RECOVERY PHRASE"),
                    ),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(rgb(DIM))
                    .child("Enter your 12- or 24-word PearTube recovery phrase to restore your channel and private Account Sync."),
            )
            .when_some(self.pair_error.clone(), |t, err| {
                t.child(div().text_xs().text_color(rgb(DANGER)).child(err))
            })
            .child(Input::new(&self.recovery_phrase_input).cleanable(true))
            .child(
                h_flex().justify_end().child(
                    Button::new("welcome-phrase-submit")
                        .primary()
                        .disabled(self.pair_busy)
                        .label(if self.pair_busy { "Restoring…" } else { "Restore Account" })
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.submit_recovery_phrase_link(window, cx);
                        })),
                ),
            )
    }

    /// Top-level "Account & Devices" card promoted to the top of Settings.
    pub fn render_account_devices_card(&self, cx: &mut Context<Self>) -> Div {
        let ident = self.identity.as_ref();
        let channel = ident
            .map(|i| i.channel.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| self.status.as_ref().map(|s| s.channel.as_str()).filter(|s| !s.is_empty()))
            .unwrap_or("")
            .to_string();
        let writers = ident.map(|i| i.writers.clone()).unwrap_or_default();
        let vault_locked = self.vault.configured && self.vault.locked;
        let pair = &self.pair_status;

        let sync_line = if vault_locked {
            if self.vault.pending_count > 0 {
                format!(
                    "Account Sync paused (vault locked · {} sealed updates queued)",
                    self.vault.pending_count
                )
            } else {
                "Account Sync paused while vault is locked.".to_string()
            }
        } else if self.account_sync.open {
            let peers = self.account_sync.authenticated_peers;
            let recs = self.account_sync.record_count;
            format!(
                "Private Account Sync active · {} connected device{} · {} synced item{}",
                peers,
                if peers == 1 { "" } else { "s" },
                recs,
                if recs == 1 { "" } else { "s" }
            )
        } else if self.status.is_some() {
            "Private Account Sync ready.".to_string()
        } else {
            "Node starting…".to_string()
        };
        let sync_color = if vault_locked {
            WARN
        } else if self.account_sync.open {
            ACCENT
        } else {
            DIM
        };

        v_flex()
            .p_5()
            .gap_4()
            .rounded(px(16.))
            .bg(rgb(CARD_ELEVATED))
            .child(
                h_flex()
                    .justify_between()
                    .items_start()
                    .gap_3()
                    .child(
                        v_flex()
                            .gap_0p5()
                            .child(div().text_base().font_weight(FontWeight::SEMIBOLD).child("Account & Devices"))
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("Link your phone, Mac, or home relay without typing a 12-word phrase. Personal library state syncs privately end-to-end."),
                            ),
                    )
                    .when(!channel.is_empty(), |row| {
                        let uri = format!("peartube://channel/{channel}");
                        row.child(
                            Button::new("settings-copy-channel-uri")
                                .ghost()
                                .small()
                                .icon(Icon::new(Lucide::Share2))
                                .label(short_hex(&channel))
                                .tooltip("Copy channel link")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(uri.clone()));
                                    this.show_notice("Copied channel link".into(), cx);
                                })),
                        )
                    }),
            )
            .child(div().text_xs().text_color(rgb(sync_color)).child(sync_line))
            .when_some(self.pair_error.clone(), |card, err| {
                card.child(div().text_xs().text_color(rgb(DANGER)).child(err))
            })
            // Linked devices list (deduplicated by key, equal-owner Keet-style controls)
            .when(!writers.is_empty(), |card| {
                let mut deduped: Vec<peartube::worker::WriterInfo> = Vec::with_capacity(writers.len());
                for w in writers {
                    let key_low = w.key.to_lowercase();
                    if let Some(existing) = deduped.iter_mut().find(|e| e.key.to_lowercase() == key_low) {
                        if existing.alias.is_empty() || existing.alias.eq_ignore_ascii_case("primary") {
                            if !w.alias.is_empty() {
                                existing.alias = w.alias;
                            }
                        }
                        if w.role.eq_ignore_ascii_case("owner") {
                            existing.role = w.role;
                        }
                        existing.self_device = existing.self_device || w.self_device;
                    } else {
                        deduped.push(w);
                    }
                }
                let owner_count = deduped
                    .iter()
                    .filter(|w| w.role.is_empty() || w.role.eq_ignore_ascii_case("owner"))
                    .count();
                let has_account_admin = ident
                    .and_then(|i| i.role.as_deref())
                    .map(|r| r.eq_ignore_ascii_case("owner"))
                    .unwrap_or(false)
                    || (self.vault.configured && !self.vault.locked);
                let rename_target = self.rename_writer_target.clone();
                let rows: Vec<_> = deduped
                    .into_iter()
                    .map(|w| {
                        let is_owner = w.role.is_empty() || w.role.eq_ignore_ascii_case("owner");
                        let custom_alias = (!w.alias.is_empty() && !w.alias.eq_ignore_ascii_case("primary"))
                            .then_some(w.alias.as_str());
                        let name = match custom_alias {
                            Some(a) => a.to_string(),
                            None if w.self_device => "This Mac".to_string(),
                            None => format!("Device ({})", &w.key[..w.key.len().min(6)]),
                        };
                        let role_label = if is_owner { "Owner" } else { w.role.as_str() };
                        let subtitle = if w.self_device {
                            format!("This Mac · {role_label}")
                        } else {
                            format!("Paired device · {role_label}")
                        };
                        let can_revoke = !w.self_device && (!is_owner || owner_count > 1 || has_account_admin);
                        let is_renaming = rename_target.as_deref() == Some(w.key.as_str());
                        let wk_rename = w.key.clone();
                        let wk_revoke = w.key.clone();
                        let initial_draft = custom_alias.unwrap_or("").to_string();
                        v_flex()
                            .gap_2()
                            .px_3()
                            .py_2()
                            .rounded(px(10.))
                            .bg(rgb(BG))
                            .child(
                                h_flex()
                                    .justify_between()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        v_flex()
                                            .gap_0p5()
                                            .child(div().text_sm().font_weight(FontWeight::MEDIUM).child(name))
                                            .child(div().text_xs().text_color(rgb(DIM)).child(subtitle)),
                                    )
                                    .child(
                                        h_flex()
                                            .gap_1p5()
                                            .child(
                                                Button::new(SharedString::from(format!("settings-rename-writer-{}", w.key)))
                                                    .ghost()
                                                    .small()
                                                    .label("Rename")
                                                    .on_click(cx.listener(move |this, _, window, cx| {
                                                        this.start_rename_writer(
                                                            wk_rename.clone(),
                                                            initial_draft.clone(),
                                                            window,
                                                            cx,
                                                        );
                                                    })),
                                            )
                                            .when(can_revoke, |acts| {
                                                acts.child(
                                                    Button::new(SharedString::from(format!("settings-revoke-writer-{}", w.key)))
                                                        .ghost()
                                                        .small()
                                                        .label("Remove")
                                                        .on_click(cx.listener(move |this, _, _, cx| {
                                                            this.revoke_linked_writer(wk_revoke.clone(), cx);
                                                        })),
                                                )
                                            }),
                                    ),
                            )
                            .when(is_renaming, |item| {
                                item.child(
                                    h_flex()
                                        .gap_2()
                                        .items_center()
                                        .child(
                                            div()
                                                .flex_1()
                                                .child(Input::new(&self.rename_writer_input).small()),
                                        )
                                        .child(
                                            Button::new(SharedString::from(format!("settings-rename-save-{}", w.key)))
                                                .primary()
                                                .small()
                                                .label("Save")
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.confirm_rename_writer(window, cx);
                                                })),
                                        )
                                        .child(
                                            Button::new(SharedString::from(format!("settings-rename-cancel-{}", w.key)))
                                                .ghost()
                                                .small()
                                                .label("Cancel")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.cancel_rename_writer(cx);
                                                })),
                                        ),
                                )
                            })
                    })
                    .collect();
                card.child(
                    v_flex()
                        .gap_1p5()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgb(DIM))
                                .child("Devices"),
                        )
                        .children(rows),
                )
            })
            // Action buttons row
            .child(
                h_flex()
                    .gap_2()
                    .flex_wrap()
                    .child(
                        Button::new("settings-add-device")
                            .small()
                            .primary()
                            .disabled(self.pair_busy || vault_locked || self.status.is_none())
                            .icon(Icon::new(Lucide::QrCode))
                            .label(if pair.active {
                                "Refresh Invite QR"
                            } else if self.pair_busy {
                                "Starting…"
                            } else {
                                "Link a new device"
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.start_device_pairing(cx);
                            })),
                    )
                    .child(
                        Button::new("settings-link-another")
                            .small()
                            .ghost()
                            .label(if self.settings_link_open {
                                "Cancel"
                            } else {
                                "Join another device…"
                            })
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.settings_link_open = !this.settings_link_open;
                                this.settings_link_fallback = false;
                                this.pair_error = None;
                                if this.settings_link_open {
                                    window.focus(&this.pair_code_input.read(cx).focus_handle(cx), cx);
                                }
                                cx.notify();
                            })),
                    ),
            )
            // Active Inviter pairing session (QR + copyable code + inline Approve/Deny)
            .when(pair.active, |card| {
                card.child(self.render_active_pairing_panel(pair, cx))
            })
            // Inline "Link to another device" candidate form
            .when(self.settings_link_open, |card| {
                card.child(self.render_settings_link_panel(cx))
            })
    }

    fn render_active_pairing_panel(&self, pair: &PairStatus, cx: &mut Context<Self>) -> Div {
        let code_copy = pair.code.clone();
        let uri_copy = pair.uri.clone();
        let ttl_label = format_remaining_ttl(pair.expires_at);

        v_flex()
            .gap_3p5()
            .p_4()
            .rounded(px(14.))
            .bg(rgb(BG))
            .border_1()
            .border_color(rgb(BRAND))
            .when_some(pair.pending_request.as_ref(), |panel, req| {
                panel.child(render_pending_approval_card(req, self.pair_busy, "settings-pair", cx))
            })
            .child(
                h_flex()
                    .gap_4()
                    .items_center()
                    .when(!pair.uri.is_empty(), |row| row.child(qr_card(&pair.uri, 240.)))
                    .child(
                        v_flex()
                            .flex_1()
                            .gap_2()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Scan with your new PearTube device"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("Or copy the short invite code below and paste it on your other device. This invite contains no secret keys and works once."),
                            )
                            .when(!pair.code.is_empty(), |col| {
                                col.child(
                                    div()
                                        .px_3()
                                        .py_2()
                                        .rounded(px(10.))
                                        .bg(rgb(CARD_ELEVATED))
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(rgb(INK))
                                        .child(pair.code.clone()),
                                )
                            })
                            .child(div().text_xs().text_color(rgb(ACCENT)).child(ttl_label))
                            .child(
                                h_flex()
                                    .gap_2()
                                    .flex_wrap()
                                    .when(!code_copy.is_empty(), |row| {
                                        row.child(
                                            Button::new("pair-copy-short-code")
                                                .small()
                                                .label("Copy invite code")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    cx.write_to_clipboard(ClipboardItem::new_string(code_copy.clone()));
                                                    this.show_notice("Copied pairing invite code".into(), cx);
                                                })),
                                        )
                                    })
                                    .when(!uri_copy.is_empty(), |row| {
                                        row.child(
                                            Button::new("pair-copy-uri")
                                                .small()
                                                .ghost()
                                                .label("Copy link")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    cx.write_to_clipboard(ClipboardItem::new_string(uri_copy.clone()));
                                                    this.show_notice("Copied pairing link".into(), cx);
                                                })),
                                        )
                                    })
                                    .child(
                                        Button::new("pair-cancel-session")
                                            .small()
                                            .ghost()
                                            .label("Cancel")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.cancel_device_pairing(cx);
                                            })),
                                    ),
                            ),
                    ),
            )
    }

    fn render_settings_link_panel(&self, cx: &mut Context<Self>) -> Div {
        let joining = self.pair_status.joining.clone();
        v_flex()
            .gap_3()
            .p_4()
            .rounded(px(14.))
            .bg(rgb(BG))
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(if self.settings_link_fallback {
                        "Link with 12-word recovery phrase"
                    } else {
                        "Link this Mac to another device"
                    }),
            )
            .child(
                div()
                    .text_xs()
                    .text_color(rgb(DIM))
                    .child(if self.settings_link_fallback {
                        "Enter the 12- or 24-word recovery phrase from your existing PearTube account."
                    } else {
                        "Paste the peartube://pair/… link or PT-… short invite code shown on your existing device."
                    }),
            )
            .child(if self.settings_link_fallback {
                Input::new(&self.recovery_phrase_input).cleanable(true)
            } else {
                Input::new(&self.pair_code_input).cleanable(true)
            })
            .when_some(joining, |t, j| t.child(render_joining_sas_card(&j.sas_code)))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("settings-toggle-link-fallback")
                            .ghost()
                            .small()
                            .label(if self.settings_link_fallback {
                                "Use invite code instead"
                            } else {
                                "Use 12-word recovery phrase"
                            })
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.settings_link_fallback = !this.settings_link_fallback;
                                this.pair_error = None;
                                if this.settings_link_fallback {
                                    window.focus(&this.recovery_phrase_input.read(cx).focus_handle(cx), cx);
                                } else {
                                    window.focus(&this.pair_code_input.read(cx).focus_handle(cx), cx);
                                }
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new("settings-link-submit")
                            .small()
                            .primary()
                            .disabled(self.pair_busy)
                            .label(if self.pair_busy {
                                "Linking…"
                            } else if self.settings_link_fallback {
                                "Link with Phrase"
                            } else {
                                "Connect & Link"
                            })
                            .on_click(cx.listener(|this, _, window, cx| {
                                if this.settings_link_fallback {
                                    this.submit_recovery_phrase_link(window, cx);
                                } else {
                                    this.submit_pair_join(window, cx);
                                }
                            })),
                    ),
            )
    }

    /// Global modal prompt when linking a device that already has 1+ locally published items.
    pub fn render_migration_modal(
        &self,
        mig: &PendingLocalMigration,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let count = mig.local_item_count;
        let target_label = if !mig.inviter_name.is_empty() {
            mig.inviter_name.clone()
        } else if !mig.channel_key.is_empty() {
            short_hex(&mig.channel_key)
        } else {
            "your linked account".to_string()
        };

        div()
            .id("migration-modal-backdrop")
            .absolute()
            .inset_0()
            .flex()
            .items_center()
            .justify_center()
            .bg(hsla(0., 0., 0., 0.72))
            .p_6()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(500.))
                    .p_6()
                    .gap_4()
                    .rounded(px(20.))
                    .bg(rgb(CARD_ELEVATED))
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                div()
                                    .text_lg()
                                    .font_weight(FontWeight::BOLD)
                                    .child("Local items on this Mac"),
                            )
                            .child(
                                Button::new("migration-close")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Close)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.cancel_local_migration(cx);
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(DIM))
                            .child(format!(
                                "This Mac has {count} locally published item{} before switching to {target_label}. Choose how you would like to continue:",
                                if count == 1 { "" } else { "s" }
                            )),
                    )
                    .child(
                        v_flex()
                            .gap_2p5()
                            .child(
                                Button::new("migration-import")
                                    .primary()
                                    .disabled(self.pair_busy)
                                    .label("Import into linked channel")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.resolve_local_migration(true, cx);
                                    })),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("Keeps your local uploads accessible alongside the linked channel and merges followed channels, watch progress, Discover creators, and Soulseek settings into Account Sync."),
                            )
                            .child(
                                Button::new("migration-replace")
                                    .ghost()
                                    .disabled(self.pair_busy)
                                    .label("Replace local channel")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.resolve_local_migration(false, cx);
                                    })),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("Switches cleanly to the linked account without merging local uploads."),
                            ),
                    ),
            )
    }
}
