//! True macOS floating Picture-in-Picture video window (`WindowKind::Floating`).
//! Stays above the main PearTube window (and other windows), drags smoothly by
//! dragging anywhere on the video, shows hover-only frosted-glass controls, and
//! hands playback seamlessly back to the main window on Expand or double-click.

#![forbid(unsafe_code)]

use std::time::{Duration, Instant};

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::base::Root;
use gpui_kit::component::{Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::playback::clock;
use peartube::worker::Entry;

use crate::app::PearTube;
use crate::external_api::ExternalPlayContext;
use crate::list::label;
use crate::play::{PlayEvent, PlayScreen};
use crate::theme::{BRAND, BRAND_HOVER, PEARL, PEARL_INK, float_edge, over_video_edge};
use crate::video_queue::VideoQueueSnapshot;

pub(crate) fn window_options(bounds: Bounds<Pixels>, bound: bool, existing: bool, music: bool) -> WindowOptions {
    let (width, height) = if bound { (px(384.), px(216.)) } else { (px(416.), px(234.)) };
    let bottom = if !existing && bound && music { px(98.) } else { px(24.) };
    let x = (bounds.origin.x + bounds.size.width - width - px(24.)).max(bounds.origin.x + px(16.));
    let y = (bounds.origin.y + bounds.size.height - height - bottom).max(bounds.origin.y + px(48.));
    // A live handoff needs an NSPanel even when bound: macOS would tab a normal window.
    let floating = existing || !bound;
    WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(Bounds::new(point(x, y), size(width, height)))),
        titlebar: None,
        focus: false,
        show: true,
        kind: if floating { WindowKind::Floating } else { WindowKind::Normal },
        is_movable: true,
        app_owns_titlebar_drag: true,
        is_resizable: floating,
        is_minimizable: false,
        window_background: WindowBackgroundAppearance::Transparent,
        window_min_size: Some(size(px(288.), px(162.))),
        app_id: Some("com.peartube.app.pip".into()),
        ..Default::default()
    }
}

pub(crate) fn commit_handoff<W, V, E>(
    window: Result<W, E>,
    view: Option<V>,
    commit: impl FnOnce(W, V),
) -> Result<(), String> {
    let (Ok(window), Some(view)) = (window, view) else {
        return Err("Failed to open the floating player window.".to_string());
    };
    commit(window, view);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::commit_handoff;

    #[test]
    fn live_pip_handoff_needs_both_window_and_view_before_reparenting() {
        let mut owner = ("main", "live");
        for (window, view) in [(Err(()), Some("live")), (Ok("pip"), None)] {
            assert!(commit_handoff(window, view, |w, v| owner = (w, v)).is_err());
            assert_eq!(owner, ("main", "live"));
        }
        commit_handoff(Ok::<_, ()>("pip"), Some("live"), |w, v| owner = (w, v)).unwrap();
        assert_eq!(owner, ("pip", "live"));
    }
}

pub struct FloatingPipHandle {
    pub window: WindowHandle<Root>,
    pub view: Entity<FloatingPipPlayer>,
}

pub struct FloatingPipPlayer {
    focus: FocusHandle,
    play: Entity<PlayScreen>,
    parent: WeakEntity<PearTube>,
    main_window: AnyWindowHandle,
    bound_to_app: bool,
    hovered: bool,
    last_click: Option<Instant>,
    _play_observer: Subscription,
    _play_events: Subscription,
}

impl FloatingPipPlayer {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        entry: Entry,
        start_pos_ms: u64,
        episodes: Vec<Entry>,
        formats: Vec<Entry>,
        external_ctx: Option<ExternalPlayContext>,
        queue_snapshot: VideoQueueSnapshot,
        bound_to_app: bool,
        parent: WeakEntity<PearTube>,
        main_window: AnyWindowHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        window.set_background_appearance(WindowBackgroundAppearance::Transparent);
        let play = cx.new(|cx| {
            let mut p = PlayScreen::new(entry, start_pos_ms, episodes, formats, window, cx);
            if let Some(ext) = external_ctx {
                p.set_external_ctx(Some(ext), cx);
            }
            p.set_queue_snapshot(queue_snapshot, cx);
            p.set_minimized(true, cx);
            p
        });
        Self::from_existing(play, bound_to_app, parent, main_window, window, cx)
    }

    pub fn from_existing(
        play: Entity<PlayScreen>,
        bound_to_app: bool,
        parent: WeakEntity<PearTube>,
        main_window: AnyWindowHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        window.set_background_appearance(WindowBackgroundAppearance::Transparent);
        play.update(cx, |p, cx| p.set_minimized(true, cx));
        let play_observer = cx.observe(&play, |_, _, cx| cx.notify());
        let parent_for_events = parent.clone();
        let main_for_events = main_window;
        let play_events = cx.subscribe_in(&play, window, move |this, _, event: &PlayEvent, window, cx| {
            match event {
                PlayEvent::Progress(id, key, pos, dur) => {
                    let id = id.clone();
                    let key = key.clone();
                    let pos = *pos;
                    let dur = *dur;
                    let _ = parent_for_events.update(cx, |app, cx| {
                        app.record_watch_progress(id, key, pos, dur, false, cx);
                    });
                }
                PlayEvent::Ended => {
                    this.close_from_pip(false, window, cx);
                    let parent_next = parent_for_events.clone();
                    let _ = main_for_events.update(cx, |_, main_win, cx| {
                        let _ = parent_next.update(cx, |app, cx| {
                            if app.has_next_in_video_queue() {
                                app.play_next_in_queue(main_win, cx);
                            }
                        });
                    });
                }
                _ => {}
            }
        });
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        FloatingPipPlayer {
            focus,
            play,
            parent,
            main_window,
            bound_to_app,
            hovered: false,
            last_click: None,
            _play_observer: play_observer,
            _play_events: play_events,
        }
    }

    pub fn set_bound_to_app_live(&mut self, bound: bool, cx: &mut Context<Self>) {
        self.bound_to_app = bound;
        peartube::keychain::configure_pip_window(bound, false);
        cx.notify();
    }

    pub fn progress_snapshot(&self, cx: &App) -> (String, String, u64, u64) {
        self.play.read(cx).progress_snapshot()
    }

    pub fn entry(&self, cx: &App) -> Entry {
        self.play.read(cx).entry().clone()
    }

    pub fn play_entity(&self) -> Entity<PlayScreen> {
        self.play.clone()
    }

    pub fn pause_playback(&mut self, cx: &mut Context<Self>) {
        self.play.update(cx, |p, cx| p.pause_playback(cx));
    }

    pub fn snapshot_for_bind(
        &self,
        cx: &App,
    ) -> (Entry, u64, Vec<Entry>, Vec<Entry>, Option<ExternalPlayContext>) {
        let st = self.play.read(cx);
        (
            st.entry().clone(),
            st.current_position_ms(),
            st.episodes().to_vec(),
            st.formats().to_vec(),
            st.external_ctx().cloned(),
        )
    }

    fn expand_to_main(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // Reparent the live AVSampleBufferDisplayLayer NSView back into the main PearTube window
        // BEFORE closing the PiP window so playback continues seamlessly with zero reload.
        peartube::keychain::reparent_video_view(false);
        peartube::keychain::unbind_pip_windows();
        let play = self.play.clone();
        let parent = self.parent.clone();
        let main_win = self.main_window;
        window.remove_window();
        let _ = main_win.update(cx, |_, main_window, cx| {
            main_window.activate_window();
            let _ = parent.update(cx, |app, cx| {
                app.floating_pip = None;
                app.restore_existing_play_from_pip(play, main_window, cx);
            });
        });
    }

    fn toggle_bind_to_app(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        // Live toggle between in-app child PiP (clamped inside main window at NSNormalWindowLevel)
        // and free-floating system PiP (NSFloatingWindowLevel across Spaces) with zero reload or flicker.
        let next = !self.bound_to_app;
        self.set_bound_to_app_live(next, cx);
        let _ = self.parent.update(cx, |app, cx| {
            app.settings.pip_bound_to_app = next;
            let _ = app.settings.save_for_vault(app.vault.configured);
            cx.notify();
        });
    }

    fn play_next_in_queue(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let parent_next = self.parent.clone();
        let main_for_next = self.main_window;
        self.close_from_pip(false, window, cx);
        let _ = main_for_next.update(cx, |_, main_win, cx| {
            let _ = parent_next.update(cx, |app, cx| {
                if app.has_next_in_video_queue() {
                    app.play_next_in_queue(main_win, cx);
                }
            });
        });
    }

    fn close_from_pip(&mut self, clear_queue: bool, window: &mut Window, cx: &mut Context<Self>) {
        let (id, key, pos, dur) = self.play.read(cx).progress_snapshot();
        let parent = self.parent.clone();
        peartube::keychain::unbind_pip_windows();
        window.remove_window();
        let _ = parent.update(cx, |app, cx| {
            app.floating_pip = None;
            if dur > 0 {
                app.record_watch_progress(id, key, pos, dur, true, cx);
            }
            if clear_queue {
                app.reset_video_queue_state();
            }
            app.notify_pip_closed(cx);
        });
    }
}

impl Render for FloatingPipPlayer {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let st = self.play.read(cx);
        let entry = st.entry().clone();
        let playing = st.is_playing();
        let buffering = st.is_buffering();
        let has_next = st.has_next_in_queue();
        let pos = st.position();
        let dur = st.duration();
        let ratio = dur
            .filter(|d| !d.is_zero())
            .map(|d| (pos.as_secs_f32() / d.as_secs_f32()).clamp(0.0, 1.0))
            .unwrap_or(0.0);
        let time_txt = match dur {
            Some(d) => format!("{} / {}", clock(pos), clock(d)),
            None => clock(pos),
        };
        let title = if !entry.base_title.is_empty() {
            entry.base_title.clone()
        } else {
            entry.title.clone()
        };
        let ep_badge = entry.season.map(|_| label(&entry));
        let show_hud = self.hovered || !playing || buffering;
        let placer = self.play.downgrade();
        let play_for_toggle = self.play.clone();
        let play_for_back = self.play.clone();
        let play_for_fwd = self.play.clone();

        let glass_circle = |id: &'static str, size_px: f32, bg: Hsla| {
            div()
                .id(id)
                .size(px(size_px))
                .rounded(px(99.))
                .bg(bg)
                .border_1()
                .border_color(over_video_edge())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(|s| s.bg(hsla(0., 0., 1., 0.24)))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        };

        div()
            .id("floating-pip-root")
            .track_focus(&self.focus)
            .relative()
            .size_full()
            .rounded(px(14.))
            .overflow_hidden()
            .bg(transparent_black())
            .border_1()
            .border_color(float_edge())
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                if this.hovered != *hovered {
                    this.hovered = *hovered;
                    cx.notify();
                }
            }))
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                match ev.keystroke.key.as_str() {
                    "space" => this.play.update(cx, |p, cx| p.toggle_play_mini(cx)),
                    "left" => this.play.update(cx, |p, cx| p.skip_mini(false, cx)),
                    "right" => this.play.update(cx, |p, cx| p.skip_mini(true, cx)),
                    "escape" => this.expand_to_main(window, cx),
                    "w" if ev.keystroke.modifiers.platform => this.close_from_pip(true, window, cx),
                    _ => {}
                }
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| {
                let now = Instant::now();
                let is_double = this
                    .last_click
                    .is_some_and(|prev| now.duration_since(prev) <= Duration::from_millis(320));
                if is_double {
                    this.last_click = None;
                    this.expand_to_main(window, cx);
                } else {
                    this.last_click = Some(now);
                    if this.bound_to_app {
                        peartube::keychain::drag_bound_pip_window();
                    } else {
                        window.start_window_move();
                    }
                }
            }))
            // Live hardware-accelerated AVSampleBufferDisplayLayer video surface
            .child(
                canvas(
                    move |bounds, window, cx| {
                        let _ = placer.update(cx, |p, _| p.place_mini(bounds, window));
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            )
            // Quiet hairline progress edge when controls are hidden
            .when(!show_hud, |root| {
                root.child(
                    div()
                        .absolute()
                        .left_0()
                        .right_0()
                        .bottom_0()
                        .h(px(2.))
                        .bg(hsla(0., 0., 1., 0.14))
                        .child(div().h_full().w(relative(ratio)).bg(rgb(BRAND_HOVER))),
                )
            })
            // Hover-only frosted-glass cinema PiP controls
            .when(show_hud, |root| {
                root.child(
                    v_flex()
                        .absolute()
                        .inset_0()
                        .justify_between()
                        .p_3()
                        .bg(hsla(0., 0., 0., 0.42))
                        // Top bar: title + Expand / Close
                        .child(
                            h_flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(
                                    h_flex()
                                        .flex_1()
                                        .min_w_0()
                                        .items_center()
                                        .gap_1p5()
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(rgb(PEARL))
                                                .truncate()
                                                .child(title),
                                        )
                                        .when_some(ep_badge, |row, tag| {
                                            row.child(
                                                div()
                                                    .px_1p5()
                                                    .py_0p5()
                                                    .rounded(px(5.))
                                                    .bg(hsla(256. / 360., 0.85, 0.72, 0.28))
                                                    .text_size(px(10.))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(rgb(PEARL))
                                                    .child(tag),
                                            )
                                        }),
                                )
                                .child(
                                    h_flex()
                                        .items_center()
                                        .gap_1p5()
                                        .child(
                                            h_flex()
                                                .id("pip-bind")
                                                .h(px(28.))
                                                .px_2p5()
                                                .gap_1()
                                                .rounded(px(99.))
                                                .bg(hsla(0., 0., 0., 0.45))
                                                .border_1()
                                                .border_color(over_video_edge())
                                                .items_center()
                                                .justify_center()
                                                .cursor_pointer()
                                                .hover(|s| s.bg(hsla(0., 0., 1., 0.24)))
                                                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.toggle_bind_to_app(window, cx);
                                                }))
                                                .child(
                                                    Icon::new(if self.bound_to_app {
                                                        Lucide::LockOpen
                                                    } else {
                                                        Lucide::Lock
                                                    })
                                                    .with_size(px(12.))
                                                    .text_color(rgb(PEARL)),
                                                )
                                                .child(
                                                    div()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(rgb(PEARL))
                                                        .child(if self.bound_to_app { "Pop out" } else { "In app" }),
                                                ),
                                        )
                                        .child(
                                            glass_circle("pip-expand", 28., hsla(0., 0., 0., 0.45))
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.expand_to_main(window, cx);
                                                }))
                                                .child(Icon::new(Lucide::Maximize2).with_size(px(13.)).text_color(rgb(PEARL))),
                                        )
                                        .child(
                                            glass_circle("pip-close", 28., hsla(0., 0., 0., 0.45))
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.close_from_pip(true, window, cx);
                                                }))
                                                .child(Icon::new(IconName::Close).with_size(px(13.)).text_color(rgb(PEARL))),
                                        ),
                                ),
                        )
                        // Center transport: -10s, Play/Pause, +10s
                        .child(
                            h_flex()
                                .w_full()
                                .items_center()
                                .justify_center()
                                .gap_3()
                                .child(
                                    glass_circle("pip-back", 34., hsla(0., 0., 0., 0.45))
                                        .on_click(move |_, _, cx| {
                                            play_for_back.update(cx, |p, cx| p.skip_mini(false, cx));
                                        })
                                        .child(Icon::new(Lucide::RotateCcw).with_size(px(15.)).text_color(rgb(PEARL))),
                                )
                                .child(
                                    div()
                                        .id("pip-play-pause")
                                        .size(px(44.))
                                        .rounded(px(99.))
                                        .bg(rgb(PEARL))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(rgb(0xffffff)))
                                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                        .on_click(move |_, _, cx| {
                                            play_for_toggle.update(cx, |p, cx| p.toggle_play_mini(cx));
                                        })
                                        .child(
                                            Icon::new(if playing { Lucide::Pause } else { Lucide::Play })
                                                .with_size(px(19.))
                                                .text_color(rgb(PEARL_INK)),
                                        ),
                                )
                                .child(
                                    glass_circle("pip-fwd", 34., hsla(0., 0., 0., 0.45))
                                        .on_click(move |_, _, cx| {
                                            play_for_fwd.update(cx, |p, cx| p.skip_mini(true, cx));
                                        })
                                        .child(Icon::new(IconName::RotateCw).with_size(px(15.)).text_color(rgb(PEARL))),
                                )
                                .when(has_next, |row| {
                                    row.child(
                                        glass_circle("pip-next", 34., hsla(0., 0., 0., 0.45))
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.play_next_in_queue(window, cx);
                                            }))
                                            .child(Icon::new(Lucide::SkipForward).with_size(px(15.)).text_color(rgb(PEARL))),
                                    )
                                }),
                        )
                        // Bottom row: timestamp + hairline progress track
                        .child(
                            v_flex()
                                .gap_1p5()
                                .child(
                                    h_flex()
                                        .justify_between()
                                        .items_center()
                                        .child(
                                            div()
                                                .text_size(px(11.))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(hsla(0., 0., 1., 0.82))
                                                .child(if buffering { "Buffering…".to_string() } else { time_txt }),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(10.))
                                                .text_color(hsla(0., 0., 1., 0.56))
                                                .child("Drag to move · Double-click to expand"),
                                        ),
                                )
                                .child(
                                    div()
                                        .w_full()
                                        .h(px(3.))
                                        .rounded(px(99.))
                                        .bg(hsla(0., 0., 1., 0.20))
                                        .overflow_hidden()
                                        .child(
                                            div()
                                                .h_full()
                                                .rounded(px(99.))
                                                .w(relative(ratio))
                                                .bg(linear_gradient(
                                                    90.,
                                                    linear_color_stop(rgb(BRAND), 0.0),
                                                    linear_color_stop(rgb(BRAND_HOVER), 1.0),
                                                )),
                                        ),
                                ),
                        ),
                )
            })
    }
}
