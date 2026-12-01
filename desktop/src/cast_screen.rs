//! TVs dialog (active TV remote, paired TVs with actionable states, `Forget`
//! confirmation, and `Pair a TV…` with `Code on the TV`) plus bottom TV remote bar.
//! Never shows a TV's IP address (`design/unified-library.md`).

#![forbid(unsafe_code)]

use std::time::Duration;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{Disableable as _, Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::{CastPlayTarget, CastReceiver};
use serde_json::json;

use crate::app::PearTube;
use crate::list::column;
use crate::play::clock;
use crate::theme::{ACCENT, BG, BRAND, CARD, CARD_ELEVATED, DANGER, DIM, INK, LINE};

pub struct CastSheetForm {
    pub pending_entry: Option<CastPlayTarget>,
    pub pair_input: Entity<InputState>,
    pub pairing_for_id: Option<String>,
    pub confirm_forget_id: Option<String>,
    pub busy: bool,
    pub error: Option<SharedString>,
}

impl CastSheetForm {
    pub fn new(
        pending_entry: Option<CastPlayTarget>,
        window: &mut Window,
        cx: &mut Context<PearTube>,
    ) -> Self {
        let pair_input = cx.new(|cx| InputState::new(window, cx).placeholder("K7M2QX"));
        CastSheetForm {
            pending_entry,
            pair_input,
            pairing_for_id: None,
            confirm_forget_id: None,
            busy: false,
            error: None,
        }
    }
}

fn tv_state_label(r: &CastReceiver, active: bool) -> &'static str {
    if active {
        "Playing"
    } else if r.current == Some(false) {
        "Needs an update"
    } else if !r.paired && r.auth != "open" {
        "Needs its code"
    } else {
        "Ready"
    }
}

impl PearTube {
    /// Renders the `TVs` dialog as a modal overlay (works over any screen,
    /// including directly over a playing video).
    pub fn render_cast_popup(&self, form: &CastSheetForm, cx: &mut Context<Self>) -> impl IntoElement {
        let receivers = self.cast.receivers.clone();
        let active_session = self.cast.session.clone();
        let headline = match &form.pending_entry {
            Some(target) if target.start_pos_ms > 0 => {
                format!("Play \"{}\" on a TV ({})", target.title, clock(Duration::from_millis(target.start_pos_ms)))
            }
            Some(target) => format!("Play \"{}\" on a TV", target.title),
            None => "TVs".into(),
        };

        let confirm_id = form.confirm_forget_id.clone();
        let cc_devices = self.chromecast_devices.clone();
        let cc_status = self.chromecast_status.clone();
        let cc_scanning = self.chromecast_scanning;
        let cc_rows: Vec<_> = cc_devices
            .into_iter()
            .map(|dev| {
                let dev_click = dev.clone();
                let active = cc_status.active
                    && cc_status
                        .device
                        .as_ref()
                        .is_some_and(|d| d.id == dev.id || d.host == dev.host);
                let profile_badge = if !dev.profile.name.is_empty() {
                    if dev.profile.max_height > 0 {
                        format!("{} · {}p", dev.profile.name, dev.profile.max_height)
                    } else {
                        dev.profile.name.clone()
                    }
                } else if !dev.model.is_empty() {
                    dev.model.clone()
                } else {
                    "Google Cast".to_string()
                };
                h_flex()
                    .id(SharedString::from(format!("cc-row-{}", dev.id)))
                    .justify_between()
                    .items_center()
                    .p_3p5()
                    .rounded(px(12.))
                    .bg(rgb(BG))
                    .border_1()
                    .border_color(if active { rgb(BRAND) } else { rgb(LINE) })
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(CARD_ELEVATED)))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.cast_to_chromecast(dev_click.clone(), window, cx);
                    }))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_3()
                            .child(Icon::new(Lucide::Cast).text_color(if active {
                                rgb(ACCENT)
                            } else {
                                rgb(INK)
                            }))
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(INK))
                                            .child(dev.name.clone()),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(if active { rgb(ACCENT) } else { rgb(DIM) })
                                            .child(if active {
                                                format!("Casting · {profile_badge}")
                                            } else {
                                                profile_badge
                                            }),
                                    ),
                            ),
                    )
                    .child(Icon::new(Lucide::ChevronRight).text_color(rgb(DIM)))
            })
            .collect();

        let rows: Vec<_> = receivers
            .into_iter()
            .map(|r| {
                let rec_id = r.id.clone();
                let click_id = r.id.clone();
                let forget_id = r.id.clone();
                let confirm_forget_id = r.id.clone();
                let active = active_session
                    .as_ref()
                    .is_some_and(|s| s.receiver_id == r.id);
                let outdated = r.current == Some(false);
                let needs_code = !r.paired && r.auth != "open" && !outdated;
                let state = tv_state_label(&r, active);
                let asking_forget = confirm_id.as_deref() == Some(r.id.as_str());
                let can_forget = r.paired;

                v_flex()
                    .id(SharedString::from(format!("cast-row-{}", r.id)))
                    .rounded(px(12.))
                    .bg(rgb(BG))
                    .border_1()
                    .border_color(if active { rgb(BRAND) } else { rgb(LINE) })
                    .child(
                        h_flex()
                            .id(SharedString::from(format!("cast-row-hit-{}", r.id)))
                            .justify_between()
                            .items_center()
                            .p_3p5()
                            .when(!outdated, |d| {
                                d.cursor_pointer()
                                    .hover(|s| s.bg(rgb(CARD_ELEVATED)))
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        if needs_code {
                                            if let Some(f) = &mut this.cast_modal {
                                                f.pairing_for_id = Some(click_id.clone());
                                                f.error = None;
                                                window.focus(&f.pair_input.read(cx).focus_handle(cx), cx);
                                            }
                                            cx.notify();
                                        } else {
                                            this.cast_to_receiver(click_id.clone(), window, cx);
                                        }
                                    }))
                            })
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_3()
                                    .child(Icon::new(Lucide::Tv).text_color(if active {
                                        rgb(ACCENT)
                                    } else if r.online && !outdated {
                                        rgb(INK)
                                    } else {
                                        rgb(DIM)
                                    }))
                                    .child(
                                        v_flex()
                                            .gap_0p5()
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(rgb(INK))
                                                    .child(r.name.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(if active {
                                                        rgb(ACCENT)
                                                    } else if outdated {
                                                        rgb(DANGER)
                                                    } else {
                                                        rgb(DIM)
                                                    })
                                                    .child(state),
                                            ),
                                    ),
                            )
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_1p5()
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .when(can_forget && !asking_forget, |this| {
                                        this.child(
                                            Button::new(SharedString::from(format!("cast-forget-{rec_id}")))
                                                .ghost()
                                                .small()
                                                .label("Forget")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    if let Some(f) = &mut this.cast_modal {
                                                        f.confirm_forget_id = Some(forget_id.clone());
                                                    }
                                                    cx.notify();
                                                })),
                                        )
                                    })
                                    .when(!outdated && !asking_forget, |this| {
                                        this.child(Icon::new(Lucide::ChevronRight).text_color(rgb(DIM)))
                                    }),
                            ),
                    )
                    .when(asking_forget, |this| {
                        this.child(
                            h_flex()
                                .justify_between()
                                .items_center()
                                .px_3p5()
                                .py_2p5()
                                .border_t_1()
                                .border_color(rgb(LINE))
                                .bg(rgb(CARD_ELEVATED))
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(rgb(DIM))
                                        .child("Forget this TV? Pairing again needs its code."),
                                )
                                .child(
                                    h_flex()
                                        .gap_1p5()
                                        .child(
                                            Button::new(SharedString::from(format!("cast-forget-cancel-{}", r.id)))
                                                .ghost()
                                                .small()
                                                .label("Cancel")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    if let Some(f) = &mut this.cast_modal {
                                                        f.confirm_forget_id = None;
                                                    }
                                                    cx.notify();
                                                })),
                                        )
                                        .child(
                                            Button::new(SharedString::from(format!("cast-forget-ok-{}", r.id)))
                                                .danger()
                                                .small()
                                                .label("Forget")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    if let Some(f) = &mut this.cast_modal {
                                                        f.confirm_forget_id = None;
                                                    }
                                                    this.remove_cast_receiver(confirm_forget_id.clone(), cx);
                                                })),
                                        ),
                                ),
                        )
                    })
            })
            .collect();
        let has_any_tv = !rows.is_empty() || !cc_rows.is_empty();

        div()
            .id("cast-modal-backdrop")
            .occlude()
            .absolute()
            .inset_0()
            .bg(hsla(0., 0., 0., 0.62))
            .flex()
            .items_center()
            .justify_center()
            .p_6()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|this, _, _, cx| this.close_cast_modal(cx)))
            .child(
                v_flex()
                    .id("cast-modal-card")
                    .w(px(520.))
                    .h(px(540.))
                    .max_w_full()
                    .max_h(px(620.))
                    .rounded(px(18.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .overflow_hidden()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(|_, _, cx| cx.stop_propagation())
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .px_5()
                            .py_4()
                            .border_b_1()
                            .border_color(rgb(LINE))
                            .child(
                                div()
                                    .flex_1()
                                    .truncate()
                                    .text_base()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(INK))
                                    .child(headline),
                            )
                            .child(
                                Button::new("close-cast-modal")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Close)
                                    .tooltip("Close")
                                    .on_click(cx.listener(|this, _, _, cx| this.close_cast_modal(cx))),
                            ),
                    )
                    .child(
                        div()
                            .id("cast-scroll")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scrollbar()
                            .child(
                                v_flex()
                                    .p_5()
                                    .gap_4()
                                    .when_some(form.error.clone(), |this, err| {
                                        this.child(div().text_sm().text_color(rgb(DANGER)).child(err))
                                    })
                                    // Active TV remote
                                    .when_some(active_session, |this, sess| {
                                        let st = &sess.state;
                                        let title = st
                                            .entry
                                            .as_ref()
                                            .map(|e| e.title.clone())
                                            .unwrap_or_else(|| sess.receiver_name.clone());
                                        let pos = Duration::from_millis(st.position_ms);
                                        let time_str = match st.duration_ms {
                                            Some(d) if d > 0 => {
                                                format!("{} / {}", clock(pos), clock(Duration::from_millis(d)))
                                            }
                                            _ => clock(pos),
                                        };
                                        let playing = st.playing;
                                        this.child(
                                            v_flex()
                                                .p_4()
                                                .gap_3()
                                                .rounded(px(14.))
                                                .bg(rgb(BG))
                                                .border_1()
                                                .border_color(rgb(BRAND))
                                                .child(
                                                    h_flex()
                                                        .justify_between()
                                                        .items_center()
                                                        .child(
                                                            v_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .gap_0p5()
                                                                .child(
                                                                    div()
                                                                        .text_xs()
                                                                        .text_color(rgb(ACCENT))
                                                                        .child(format!("Playing on {}", sess.receiver_name)),
                                                                )
                                                                .child(
                                                                    div()
                                                                        .text_sm()
                                                                        .font_weight(FontWeight::SEMIBOLD)
                                                                        .truncate()
                                                                        .child(title),
                                                                )
                                                                .child(div().text_xs().text_color(rgb(DIM)).child(time_str)),
                                                        )
                                                        .child(
                                                            Button::new("tv-modal-stop")
                                                                .ghost()
                                                                .small()
                                                                .label("Stop")
                                                                .on_click(cx.listener(|this, _, _, cx| this.stop_casting(cx))),
                                                        ),
                                                )
                                                .child(
                                                    h_flex()
                                                        .items_center()
                                                        .gap_2()
                                                        .child(
                                                            Button::new("tv-modal-back10")
                                                                .ghost()
                                                                .small()
                                                                .icon(Icon::new(Lucide::RotateCcw))
                                                                .tooltip("Back 10 seconds")
                                                                .on_click(cx.listener(|this, _, _, cx| {
                                                                    this.send_cast_control(
                                                                        json!({ "action": "skip", "deltaMs": -10000 }),
                                                                        cx,
                                                                    );
                                                                })),
                                                        )
                                                        .child(
                                                            Button::new("tv-modal-toggle")
                                                                .primary()
                                                                .small()
                                                                .icon(if playing { IconName::Pause } else { IconName::Play })
                                                                .label(if playing { "Pause" } else { "Play" })
                                                                .on_click(cx.listener(|this, _, _, cx| {
                                                                    this.send_cast_control(json!({ "action": "togglePlay" }), cx);
                                                                })),
                                                        )
                                                        .child(
                                                            Button::new("tv-modal-fwd10")
                                                                .ghost()
                                                                .small()
                                                                .icon(IconName::RotateCw)
                                                                .tooltip("Forward 10 seconds")
                                                                .on_click(cx.listener(|this, _, _, cx| {
                                                                    this.send_cast_control(
                                                                        json!({ "action": "skip", "deltaMs": 10000 }),
                                                                        cx,
                                                                    );
                                                                })),
                                                        ),
                                                ),
                                        )
                                    })
                                    // Active Chromecast remote
                                    .when(cc_status.active, |this| {
                                        let dev_name = cc_status
                                            .device
                                            .as_ref()
                                            .map(|d| d.name.clone())
                                            .unwrap_or_else(|| "Chromecast".to_string());
                                        let cc_title = if !cc_status.title.is_empty() {
                                            cc_status.title.clone()
                                        } else {
                                            dev_name.clone()
                                        };
                                        let cc_playing = cc_status.player_state.eq_ignore_ascii_case("PLAYING")
                                            || cc_status.player_state.eq_ignore_ascii_case("BUFFERING");
                                        let cur_s = cc_status.current_time.max(0.0);
                                        let dur_s = cc_status.duration.max(0.0);
                                        let time_str = if dur_s > 0.0 {
                                            format!(
                                                "{} / {}",
                                                clock(Duration::from_secs_f64(cur_s)),
                                                clock(Duration::from_secs_f64(dur_s))
                                            )
                                        } else {
                                            clock(Duration::from_secs_f64(cur_s))
                                        };
                                        this.child(
                                            v_flex()
                                                .p_4()
                                                .gap_3()
                                                .rounded(px(14.))
                                                .bg(rgb(BG))
                                                .border_1()
                                                .border_color(rgb(BRAND))
                                                .child(
                                                    h_flex()
                                                        .justify_between()
                                                        .items_center()
                                                        .child(
                                                            v_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .gap_0p5()
                                                                .child(
                                                                    div()
                                                                        .text_xs()
                                                                        .text_color(rgb(ACCENT))
                                                                        .child(format!("Chromecast · {dev_name}")),
                                                                )
                                                                .child(
                                                                    div()
                                                                        .text_sm()
                                                                        .font_weight(FontWeight::SEMIBOLD)
                                                                        .truncate()
                                                                        .child(cc_title),
                                                                )
                                                                .child(div().text_xs().text_color(rgb(DIM)).child(time_str)),
                                                        )
                                                        .child(
                                                            Button::new("cc-modal-stop")
                                                                .ghost()
                                                                .small()
                                                                .label("Stop")
                                                                .on_click(cx.listener(|this, _, _, cx| this.stop_chromecast(cx))),
                                                        ),
                                                )
                                                .child(
                                                    h_flex()
                                                        .items_center()
                                                        .gap_2()
                                                        .child(
                                                            Button::new("cc-modal-back10")
                                                                .ghost()
                                                                .small()
                                                                .icon(Icon::new(Lucide::RotateCcw))
                                                                .tooltip("Back 10 seconds")
                                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                                    this.control_chromecast("seek", Some((cur_s - 10.0).max(0.0)), cx);
                                                                })),
                                                        )
                                                        .child(
                                                            Button::new("cc-modal-toggle")
                                                                .primary()
                                                                .small()
                                                                .icon(if cc_playing { IconName::Pause } else { IconName::Play })
                                                                .label(if cc_playing { "Pause" } else { "Play" })
                                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                                    this.control_chromecast(if cc_playing { "pause" } else { "play" }, None, cx);
                                                                })),
                                                        )
                                                        .child(
                                                            Button::new("cc-modal-fwd10")
                                                                .ghost()
                                                                .small()
                                                                .icon(IconName::RotateCw)
                                                                .tooltip("Forward 10 seconds")
                                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                                    this.control_chromecast("seek", Some(cur_s + 10.0), cx);
                                                                })),
                                                        ),
                                                ),
                                        )
                                    })
                                    // Discovered Chromecast / Google Cast TVs
                                    .child(
                                        v_flex()
                                            .gap_2()
                                            .child(
                                                h_flex()
                                                    .justify_between()
                                                    .items_center()
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(FontWeight::SEMIBOLD)
                                                            .text_color(rgb(DIM))
                                                            .child("Chromecast & Google Cast TVs"),
                                                    )
                                                    .child(
                                                        Button::new("cc-rescan")
                                                            .ghost()
                                                            .xsmall()
                                                            .disabled(cc_scanning)
                                                            .icon(Icon::new(Lucide::RefreshCw).with_size(px(12.)))
                                                            .label(if cc_scanning { "Scanning…" } else { "Scan" })
                                                            .on_click(cx.listener(|this, _, _, cx| {
                                                                this.refresh_chromecast(true, cx);
                                                            })),
                                                    ),
                                            )
                                            .when(!cc_rows.is_empty(), |col| col.children(cc_rows)),
                                    )
                                    // Paired & nearby PearTube TVs
                                    .when(!has_any_tv, |this| {
                                        this.child(
                                            v_flex()
                                                .p_5()
                                                .gap_1p5()
                                                .items_center()
                                                .text_center()
                                                .rounded(px(12.))
                                                .bg(rgb(BG))
                                                .border_1()
                                                .border_color(rgb(LINE))
                                                .child(Icon::new(Lucide::Tv).text_color(rgb(DIM)))
                                                .child(
                                                    div()
                                                        .text_sm()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(rgb(INK))
                                                        .child("Looking for TVs on your network…"),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(rgb(DIM))
                                                        .child("Chromecast devices appear automatically, or open PearTube Receiver on your TV."),
                                                ),
                                        )
                                    })
                                    .when(!rows.is_empty(), |this| {
                                        this.child(
                                            v_flex()
                                                .gap_2()
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("PearTube Receivers"),
                                                )
                                                .children(rows),
                                        )
                                    })
                                    // Pair a TV…
                                    .child(
                                        v_flex()
                                            .pt_3()
                                            .gap_2()
                                            .border_t_1()
                                            .border_color(rgb(LINE))
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .child("Pair a TV…"),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(rgb(DIM))
                                                    .child("Code on the TV"),
                                            )
                                            .child(
                                                h_flex()
                                                    .gap_2()
                                                    .items_center()
                                                    .child(div().flex_1().child(Input::new(&form.pair_input).cleanable(true)))
                                                    .child(
                                                        Button::new("tv-pair-submit")
                                                            .primary()
                                                            .small()
                                                            .label(if form.busy { "Pairing…" } else { "Pair" })
                                                            .on_click(cx.listener(|this, _, window, cx| {
                                                                this.pair_cast_tv(window, cx);
                                                            })),
                                                    ),
                                            ),
                                    ),
                            ),
                    ),
            )
    }

    pub fn render_cast_remote_bar(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        if self.cast.session.is_none() && self.chromecast_status.active {
            let st = &self.chromecast_status;
            let dev_name = st
                .device
                .as_ref()
                .map(|d| d.name.clone())
                .unwrap_or_else(|| "Chromecast".to_string());
            let title = if !st.title.is_empty() {
                st.title.clone()
            } else {
                dev_name.clone()
            };
            let cur_s = st.current_time.max(0.0);
            let dur_s = st.duration.max(0.0);
            let ratio = if dur_s > 0.0 {
                (cur_s / dur_s).clamp(0.0, 1.0) as f32
            } else {
                0.0
            };
            let time_str = if dur_s > 0.0 {
                format!(
                    "{} / {}",
                    clock(Duration::from_secs_f64(cur_s)),
                    clock(Duration::from_secs_f64(dur_s))
                )
            } else {
                clock(Duration::from_secs_f64(cur_s))
            };
            let state_label = match st.player_state.to_ascii_uppercase().as_str() {
                "PLAYING" => "Playing",
                "PAUSED" => "Paused",
                "BUFFERING" => "Buffering…",
                _ => "Connected",
            };
            let playing = st.player_state.eq_ignore_ascii_case("PLAYING")
                || st.player_state.eq_ignore_ascii_case("BUFFERING");
            let back_pos = (cur_s - 15.0).max(0.0);
            let fwd_pos = if dur_s > 0.0 {
                (cur_s + 15.0).min(dur_s)
            } else {
                cur_s + 15.0
            };
            return Some(
                v_flex()
                    .occlude()
                    .border_t_1()
                    .border_color(rgb(LINE))
                    .bg(rgb(CARD))
                    .child(
                        div()
                            .w_full()
                            .h(px(3.))
                            .bg(hsla(0., 0., 1., 0.08))
                            .when(dur_s > 0.0, |bar| {
                                bar.child(div().h_full().w(relative(ratio)).bg(rgb(ACCENT)))
                            }),
                    )
                    .child(
                        column().py_2p5().child(
                            h_flex()
                                .justify_between()
                                .items_center()
                                .gap_4()
                                .child(
                                    h_flex()
                                        .items_center()
                                        .gap_3()
                                        .flex_1()
                                        .min_w_0()
                                        .child(
                                            h_flex()
                                                .items_center()
                                                .gap_1p5()
                                                .child(
                                                    div()
                                                        .w(px(8.))
                                                        .h(px(8.))
                                                        .rounded(px(99.))
                                                        .bg(if playing {
                                                            rgb(0x34d399)
                                                        } else {
                                                            rgb(ACCENT)
                                                        }),
                                                )
                                                .child(Icon::new(Lucide::Cast).text_color(rgb(ACCENT))),
                                        )
                                        .child(
                                            v_flex()
                                                .flex_1()
                                                .min_w_0()
                                                .child(
                                                    h_flex()
                                                        .items_center()
                                                        .gap_2()
                                                        .min_w_0()
                                                        .child(
                                                            div()
                                                                .text_sm()
                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                .truncate()
                                                                .child(title),
                                                        )
                                                        .when(st.passthrough, |row| {
                                                            row.child(
                                                                div()
                                                                    .px_2()
                                                                    .py_0p5()
                                                                    .rounded(px(99.))
                                                                    .bg(rgb(0x132620))
                                                                    .border_1()
                                                                    .border_color(rgb(0x1f513f))
                                                                    .text_xs()
                                                                    .text_color(rgb(0xa7f3d0))
                                                                    .child("Direct to TV"),
                                                            )
                                                        }),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(rgb(DIM))
                                                        .child(format!(
                                                            "Casting to {dev_name} · {state_label} · {time_str}"
                                                        )),
                                                ),
                                        ),
                                )
                                .child(
                                    h_flex()
                                        .items_center()
                                        .gap_1p5()
                                        .child(
                                            Button::new("cc-bar-back")
                                                .ghost()
                                                .small()
                                                .label("-15s")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.control_chromecast("seek", Some(back_pos), cx);
                                                })),
                                        )
                                        .child(
                                            Button::new("cc-bar-toggle")
                                                .primary()
                                                .small()
                                                .icon(if playing { IconName::Pause } else { IconName::Play })
                                                .tooltip(if playing { "Pause" } else { "Play" })
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.control_chromecast(if playing { "pause" } else { "play" }, None, cx);
                                                })),
                                        )
                                        .child(
                                            Button::new("cc-bar-fwd")
                                                .ghost()
                                                .small()
                                                .label("+15s")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.control_chromecast("seek", Some(fwd_pos), cx);
                                                })),
                                        )
                                        .child(
                                            Button::new("cc-bar-sheet")
                                                .ghost()
                                                .small()
                                                .label("TVs")
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.open_cast_sheet(None, window, cx);
                                                })),
                                        )
                                        .child(
                                            Button::new("cc-bar-stop")
                                                .ghost()
                                                .small()
                                                .label("Stop")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.stop_chromecast(cx);
                                                })),
                                        ),
                                ),
                        ),
                    ),
            );
        }
        let session = self.cast.session.as_ref()?;
        let st = &session.state;
        let title = st
            .entry
            .as_ref()
            .map(|e| e.title.clone())
            .unwrap_or_else(|| session.receiver_name.clone());
        let pos = Duration::from_millis(st.position_ms);
        let time_str = match st.duration_ms {
            Some(d) if d > 0 => format!("{} / {}", clock(pos), clock(Duration::from_millis(d))),
            _ => clock(pos),
        };
        let playing = st.playing;
        let has_entry = st.entry.is_some();

        Some(
            div()
                .border_t_1()
                .border_color(rgb(LINE))
                .bg(rgb(CARD))
                .child(
                    column().py_2p5().child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_4()
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_3()
                                    .flex_1()
                                    .min_w_0()
                                    .child(Icon::new(Lucide::Tv).text_color(rgb(ACCENT)))
                                    .child(
                                        v_flex()
                                            .flex_1()
                                            .min_w_0()
                                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(title))
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(rgb(DIM))
                                                    .child(format!("{} · {time_str}", session.receiver_name)),
                                            ),
                                    ),
                            )
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_1p5()
                                    .when(has_entry, |this| {
                                        this.child(
                                            Button::new("rc-back10")
                                                .ghost()
                                                .small()
                                                .icon(Icon::new(Lucide::RotateCcw))
                                                .tooltip("Back 10 seconds")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.send_cast_control(
                                                        json!({ "action": "skip", "deltaMs": -10000 }),
                                                        cx,
                                                    );
                                                })),
                                        )
                                        .child(
                                            Button::new("rc-toggle")
                                                .primary()
                                                .small()
                                                .icon(if playing { IconName::Pause } else { IconName::Play })
                                                .tooltip(if playing { "Pause" } else { "Play" })
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.send_cast_control(json!({ "action": "togglePlay" }), cx);
                                                })),
                                        )
                                        .child(
                                            Button::new("rc-fwd10")
                                                .ghost()
                                                .small()
                                                .icon(IconName::RotateCw)
                                                .tooltip("Forward 10 seconds")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.send_cast_control(
                                                        json!({ "action": "skip", "deltaMs": 10000 }),
                                                        cx,
                                                    );
                                                })),
                                        )
                                    })
                                    .child(
                                        Button::new("rc-sheet")
                                            .ghost()
                                            .small()
                                            .label("TVs")
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.open_cast_sheet(None, window, cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("rc-stop")
                                            .ghost()
                                            .small()
                                            .label("Stop")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.stop_casting(cx);
                                            })),
                                    ),
                            ),
                    ),
                ),
        )
    }
}
