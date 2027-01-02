use super::*;

#[test]
fn mse_evict_cut_never_deletes_active_gop_keyframe() {
    let mut ctrl = PlayerController::default();
    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    for kf in [0.0, 8.0, 16.0, 24.0, 32.0] {
        ctrl.on_mse_segment(kf, kf + 8.0, (kf * 1000.0) as u32);
    }

    let cut1 = ctrl.safe_mse_evict_cut(22.8, 1.5, 0.0, 36.0);
    assert!((cut1 - 15.95).abs() < 1e-6, "expected 15.95, got {cut1}");

    let cut2 = ctrl.safe_mse_evict_cut(22.8, 1.5, 16.0, 36.0);
    assert_eq!(cut2, 0.0);

    let cut3 = ctrl.safe_mse_evict_cut(26.5, 10.0, 16.0, 36.0);
    assert!((cut3 - 16.5).abs() < 1e-6, "expected 16.5, got {cut3}");
}

#[test]
fn buffer_horizon_gates_mse_webcodecs_and_software_modes() {
    let mut ctrl = PlayerController::default();
    ctrl.reset(10.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.apply_clock(10.0, 1000.0, true, 0.0, 0.0);
    ctrl.on_mse_segment(10.0, 22.0, 10_000);
    ctrl.on_audio_chunk(48_000, 48_000 * 7);
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0));
    ctrl.on_mse_segment(22.0, 27.0, u32::MAX);
    assert!(ctrl.buffered_ahead(1000.0, 0.0, 0));
    assert!(!ctrl.buffered_ahead(3000.0, 0.0, 0));
}

#[test]
fn repeated_pumps_between_credits_do_not_compound_clock() {
    let mut ctrl = PlayerController::default();
    ctrl.reset(5.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.apply_clock(5.0, 1000.0, true, 0.0, 0.0);
    let mut decoder_clock = 5.0;
    for _ in 0..96 {
        decoder_clock = ctrl.media_time(1200.0);
    }
    assert!((decoder_clock - 5.2).abs() < 1e-6, "expected 5.2s, got {decoder_clock}");
    assert!((ctrl.media_time(1200.0) - 5.2).abs() < 1e-6);
}

#[test]
fn evaluate_mse_tick_computes_eviction_drift_rate_and_stall_snap() {
    let mut ctrl = PlayerController::default();
    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    for kf in [0.0, 8.0, 16.0, 24.0] {
        ctrl.on_mse_segment(kf, kf + 8.0, (kf * 1000.0) as u32);
    }
    let act1 = ctrl.evaluate_mse_tick(10.0, 10.12, 0.0, 24.0, 4, false, true, 180.0, false, 14.0, 4.0, false);
    assert_eq!(act1.snap_to, -1.0);
    assert!((act1.playback_rate - 0.98).abs() < 1e-6);
    assert!(!act1.exit_rebuffer);

    let act2 = ctrl.evaluate_mse_tick(18.0, 17.4, 0.0, 28.0, 2, true, true, 180.0, false, 10.0, 4.0, false);
    assert!((act2.evict_to - 15.0).abs() < 1e-6);
    assert!((act2.snap_to - 18.0).abs() < 1e-6);
    assert!((act2.max_evict_cap - 15.95).abs() < 1e-6);

    let act3 = ctrl.evaluate_mse_tick(18.0, 17.0, 16.0, 24.0, 2, false, true, 180.0, true, 2.5, 1.5, false);
    assert!(act3.exit_rebuffer);
    assert!((act3.snap_to - 18.0).abs() < 1e-6);

    let (start_b, end_b, evict_b, max_f) = PlayerController::prefetch_plan(10, 200 * 1024 * 1024, 2 * 1024 * 1024);
    assert_eq!((start_b, end_b, evict_b, max_f), (10, 15, 8, 4));
}

#[test]
fn letterbox_detector_settles_after_three_samples_and_stops_on_1080p() {
    let mut ctrl = PlayerController::default();
    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::WebCodecs);
    let (sw, sh, fw, fh) = (160u32, 90u32, 1920u32, 1080u32);
    let mut rgba = vec![0u8; (sw * sh * 4) as usize];
    for y in 12..78 {
        for x in 0..sw as usize {
            let idx = (y * sw as usize + x) * 4;
            rgba[idx] = 120;
            rgba[idx + 1] = 120;
            rgba[idx + 2] = 120;
            rgba[idx + 3] = 255;
        }
    }
    let mut settled = None;
    for _ in 0..16 {
        if ctrl.crop_sample_due(fw) {
            if let Some(c) = ctrl.probe_letterbox(&rgba, sw, sh, fw, fh, true) {
                settled = Some(c);
            }
        }
    }
    let c = settled.expect("3 agreeing samples must emit crop");
    assert!(!c.full && c.top == 144 && c.bottom == 936);
    assert_eq!(ctrl.crop_readbacks, 3);
    for _ in 0..100 {
        assert!(!ctrl.crop_sample_due(fw));
    }
}

#[test]
fn post_seek_grace_window_suppresses_rate_bend_and_soft_snap_for_600ms() {
    let mut ctrl = PlayerController::default();
    ctrl.reset_for_seek(100.0, 0.0, true, true, VideoOutputMode::Mse);
    for kf in [84.0, 92.0, 100.0, 108.0] {
        ctrl.on_mse_segment(kf, kf + 8.0, (kf * 1000.0) as u32);
    }
    ctrl.apply_clock(100.0, 5000.0, false, 0.0, 0.0);
    let pre_play = ctrl.evaluate_mse_tick(100.0, 100.5, 84.0, 116.0, 4, true, true, 300.0, false, 16.0, 4.0, false);
    assert_eq!(pre_play.playback_rate, 1.0);
    assert_eq!(pre_play.snap_to, -1.0);
    assert!(pre_play.evict_to > 0.0);

    ctrl.apply_clock(100.0, 5100.0, true, 0.0, 0.0);
    ctrl.apply_clock(100.3, 5400.0, true, 0.0, 0.0);
    let in_grace = ctrl.evaluate_mse_tick(100.3, 100.8, 84.0, 116.0, 4, true, true, 300.0, false, 15.0, 4.0, false);
    assert_eq!(in_grace.playback_rate, 1.0);
    assert_eq!(in_grace.snap_to, -1.0);
    let rebuf_exit = ctrl.evaluate_mse_tick(100.3, 100.8, 100.0, 116.0, 2, false, true, 300.0, true, 2.0, 1.0, false);
    assert!(rebuf_exit.exit_rebuffer);

    ctrl.apply_clock(100.6, 5700.0, true, 0.0, 0.0);
    let after_rate = ctrl.evaluate_mse_tick(100.6, 100.75, 100.0, 116.0, 4, false, true, 300.0, false, 15.0, 4.0, false);
    assert!((after_rate.playback_rate - 0.98).abs() < 1e-6);
    let after_snap = ctrl.evaluate_mse_tick(100.6, 101.2, 100.0, 116.0, 2, true, true, 300.0, false, 15.0, 4.0, false);
    assert!((after_snap.snap_to - 100.6).abs() < 1e-6);

    let mut rules = String::new();
    PlayerController::write_rules_json(&mut rules, 600.0);
    assert!(rules.contains(r#""minAudioPrimeSec":0.03"#), "rules={rules}");
    assert!(rules.contains(r#""rebufferAudioSec":0.45"#), "rules={rules}");
}

#[test]
fn bitrate_aware_mse_caps_and_high_bitrate_eviction() {
    let mut ctrl = PlayerController::default();
    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
    ctrl.on_audio_chunk(48_000, 48_000 * 8);

    ctrl.set_media_bps(3_000_000.0);
    ctrl.on_mse_segment(0.0, 10.0, 0);
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "10s < 14s at 24 Mbps");
    ctrl.on_mse_segment(10.0, 14.5, 10_000);
    assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "14.5s >= 14s at 24 Mbps");

    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
    ctrl.set_media_bps(4_500_000.0);
    ctrl.on_audio_chunk(48_000, 48_000 * 8);
    ctrl.on_mse_segment(0.0, 10.0, 0);
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "10s < 10.67s at 36 Mbps");
    ctrl.on_mse_segment(10.0, 11.0, 10_000);
    assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "11.0s >= 10.67s at 36 Mbps");

    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
    ctrl.set_media_bps(10_000_000.0);
    ctrl.on_audio_chunk(48_000, 48_000 * 8);
    ctrl.on_mse_segment(0.0, 4.8, 0);
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "4.8s < 5.0s floor at 80 Mbps");
    ctrl.on_mse_segment(4.8, 5.2, 4_000);
    assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "5.2s >= 5.0s floor at 80 Mbps");

    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
    ctrl.set_media_bps(20_000_000.0);
    ctrl.on_audio_chunk(48_000, 48_000 * 8);
    ctrl.on_mse_segment(0.0, 4.8, 0);
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "4.8s < 5.0s floor");
    ctrl.on_mse_segment(4.8, 5.2, 4_000);
    assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "5.2s >= 5.0s floor");

    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
    ctrl.set_media_bps(10_000_000.0);
    ctrl.set_net_bps(40_000_000.0);
    assert!((ctrl.mse_max_video_secs() - 3.0).abs() < 1e-6);
    ctrl.on_audio_chunk(48_000, 48_000 * 4);
    ctrl.on_mse_segment(0.0, 2.8, 0);
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "2.8s < 3.0s on healthy LAN 4K");
    ctrl.on_mse_segment(2.8, 3.1, 2_800);
    assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "3.1s video + 4s audio >= 3.0s/3.5s cap on healthy LAN 4K");

    ctrl.set_net_bps(12_000_000.0);
    assert!((ctrl.mse_max_video_secs() - 5.0).abs() < 1e-6);
    ctrl.set_net_bps(0.0);

    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.set_media_bps(3_500_000.0);
    for kf in [0.0, 2.0, 4.0, 6.0, 8.0, 10.0] {
        ctrl.on_mse_segment(kf, kf + 2.0, (kf * 1000.0) as u32);
    }
    let act_mid_early = ctrl.evaluate_mse_tick(5.5, 5.5, 0.0, 14.0, 4, false, true, 180.0, false, 8.5, 4.0, false);
    assert_eq!(act_mid_early.evict_to, 0.0, "5.5s <= 6.0s trigger on < 5 MB/s must not evict yet");
    let act_mid = ctrl.evaluate_mse_tick(9.5, 9.5, 0.0, 14.0, 4, false, true, 180.0, false, 4.5, 4.0, false);
    assert!((act_mid.evict_to - 6.5).abs() < 1e-6, "expected evict_to=6.5 (9.5 - 3.0), got {}", act_mid.evict_to);

    ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
    ctrl.set_media_bps(10_000_000.0);
    for kf in [0.0, 2.0, 4.0, 6.0, 8.0, 10.0] {
        ctrl.on_mse_segment(kf, kf + 2.0, (kf * 1000.0) as u32);
    }
    let act_hi_early = ctrl.evaluate_mse_tick(2.8, 2.8, 0.0, 14.0, 4, false, true, 180.0, false, 11.2, 4.0, false);
    assert_eq!(act_hi_early.evict_to, 0.0, "2.8s <= 3.0s trigger on >= 5 MB/s must not evict yet");
    let act = ctrl.evaluate_mse_tick(8.5, 8.5, 0.0, 14.0, 4, false, true, 180.0, false, 5.5, 4.0, false);
    assert!((act.evict_to - 7.0).abs() < 1e-6, "expected evict_to=7.0 (8.5 - 1.5), got {}", act.evict_to);
}

#[test]
fn hidden_replay_pending_paces_sw_video_while_audio_cushion_holds() {
    let mut ctrl = PlayerController::default();
    ctrl.reset(600.0, 1000.0, true, true, VideoOutputMode::Software);
    ctrl.hidden_replay_pending = true;
    ctrl.queued_audio_sec = 5.2;
    ctrl.queued_video_sec = 1.0;
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0));
    ctrl.queued_video_sec = 2.6;
    assert!(ctrl.buffered_ahead(1000.0, 0.0, 0));
    ctrl.queued_audio_sec = 1.9;
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0));
    ctrl.hidden_replay_pending = false;
    ctrl.queued_audio_sec = 4.5;
    assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0));
    ctrl.queued_audio_sec = 6.1;
    assert!(ctrl.buffered_ahead(1000.0, 0.0, 0));
}
