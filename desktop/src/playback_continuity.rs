//! Pure playback continuity, chapter normalization, Skip Intro / Recap /
//! Credits / Up Next prompt detection, related-video loop filtering, and
//! banner auto-dismiss timing constants shared by PearTube Desktop and
//! PearTubeReceiver.

#![forbid(unsafe_code)]

use std::collections::HashSet;

use crate::api::{DiscoverItem, VideoChapter};

pub const NOTICE_AUTO_DISMISS_MS: u64 = 4_500;
pub const ERROR_AUTO_DISMISS_MS: u64 = 6_500;
pub const LIKED_UNDO_AUTO_DISMISS_MS: u64 = 6_000;

const MIN_INTRO_CHAPTER_MS: u64 = 8_000;
const MAX_INTRO_CHAPTER_MS: u64 = 240_000;
const MAX_INTRO_START_MS: u64 = 600_000;
const INTRO_END_MARGIN_MS: u64 = 1_500;
const FALLBACK_EPISODE_MIN_DURATION_MS: u64 = 12 * 60_000;
const FALLBACK_INTRO_START_MS: u64 = 0;
const FALLBACK_INTRO_END_MS: u64 = 95_000;
const FALLBACK_INTRO_SKIP_MS: u64 = 85_000;
const FALLBACK_INTRO_TAIL_GUARD_MS: u64 = 30_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NormalizedChapter {
    pub title: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SkipPromptKind {
    Intro,
    Recap,
    CreditsNextEpisode,
    UpNextVideo,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkipPrompt {
    pub kind: SkipPromptKind,
    pub label: String,
    pub target_ms: Option<u64>,
    pub action_is_next: bool,
    pub key: String,
}

/// Normalizes container chapters or Discover (YouTube/Rumble) chapters into
/// sorted millisecond spans with inferred `end_ms` bounds. Prefers container
/// chapters whenever non-empty.
pub fn normalize_chapters(
    container_chapters: &[player::Chapter],
    discover_chapters: &[VideoChapter],
    duration_ms: u64,
) -> Vec<NormalizedChapter> {
    let mut raw: Vec<(String, u64, Option<u64>)> = if !container_chapters.is_empty() {
        container_chapters
            .iter()
            .enumerate()
            .map(|(idx, ch)| {
                let title = ch
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("Chapter {}", idx + 1));
                let start_ms = ch.start.as_millis() as u64;
                let end_ms = ch.end.map(|e| e.as_millis() as u64).filter(|&e| e > start_ms);
                (title, start_ms, end_ms)
            })
            .collect()
    } else {
        discover_chapters
            .iter()
            .enumerate()
            .map(|(idx, ch)| {
                let trimmed = ch.title.trim();
                let title = if trimmed.is_empty() {
                    format!("Chapter {}", idx + 1)
                } else {
                    trimmed.to_string()
                };
                let start_ms = ch.start_sec.saturating_mul(1_000);
                let end_ms = ch
                    .end_sec
                    .map(|e| e.saturating_mul(1_000))
                    .filter(|&e| e > start_ms);
                (title, start_ms, end_ms)
            })
            .collect()
    };

    // The same bounds as the web, phone, TV and iOS players: drop duplicate starts and starts at or past the
    // end; clamp an explicit end to the next start and the duration, else end at the next start, else the
    // duration; drop zero-length spans. A last chapter with no end and no known duration stays open (end = start).
    raw.sort_by_key(|(_, start_ms, _)| *start_ms);
    raw.dedup_by_key(|(_, start_ms, _)| *start_ms);
    if duration_ms > 0 {
        raw.retain(|(_, start_ms, _)| *start_ms < duration_ms);
    }

    let mut out = Vec::with_capacity(raw.len());
    for (idx, (title, start_ms, explicit_end)) in raw.iter().enumerate() {
        let (start_ms, explicit_end) = (*start_ms, *explicit_end);
        let next_start = raw.get(idx + 1).map(|(_, s, _)| *s);
        let limit = match (next_start, duration_ms) {
            (Some(ns), 0) => Some(ns),
            (Some(ns), d) => Some(ns.min(d)),
            (None, 0) => None,
            (None, d) => Some(d),
        };
        let Some(limit) = limit else {
            let end_ms = explicit_end.unwrap_or(start_ms);
            out.push(NormalizedChapter { title: title.clone(), start_ms, end_ms });
            continue;
        };
        let end_ms = explicit_end.map_or(limit, |e| e.min(limit));
        if end_ms > start_ms {
            out.push(NormalizedChapter { title: title.clone(), start_ms, end_ms });
        }
    }
    out
}

fn normalize_title_tokens(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    let mut last_space = true;
    for ch in title.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            last_space = false;
        } else if !last_space {
            out.push(' ');
            last_space = true;
        }
    }
    out.trim().to_string()
}

fn classify_intro_chapter(title: &str) -> Option<(SkipPromptKind, &'static str)> {
    let norm = normalize_title_tokens(title);
    if norm.is_empty() {
        return None;
    }
    if norm.contains("previously on") || norm.contains("recap") {
        return Some((SkipPromptKind::Recap, "Skip Recap"));
    }
    let exact_op = matches!(norm.as_str(), "op" | "op1" | "op 1");
    let keyword_intro = norm.contains("intro")
        || norm.contains("opening credits")
        || norm.contains("opening theme")
        || norm.contains("opening")
        || norm.contains("theme song")
        || norm.contains("title sequence");
    if exact_op || keyword_intro {
        return Some((SkipPromptKind::Intro, "Skip Intro"));
    }
    None
}

fn is_credits_chapter(title: &str) -> bool {
    let norm = normalize_title_tokens(title);
    if norm.is_empty() {
        return false;
    }
    let exact_ed = matches!(norm.as_str(), "ed" | "ed1" | "ed 1");
    let keyword_credits = norm.contains("end credits")
        || norm.contains("closing credits")
        || norm.contains("credits")
        || norm.contains("outro")
        || norm.contains("ending")
        || norm.contains("closing")
        || norm.contains("epilogue")
        || norm.contains("next episode")
        || norm.contains("preview");
    exact_ed || keyword_credits
}

fn intro_chapter_max_start_ms(duration_ms: u64) -> u64 {
    if duration_ms > 0 {
        MAX_INTRO_START_MS.min(duration_ms.saturating_mul(35) / 100)
    } else {
        MAX_INTRO_START_MS
    }
}

/// Detects an active Skip Intro or Skip Recap prompt from chapters, or falls
/// back to a time-based Skip Intro window for TV episodes without an intro chapter.
pub fn detect_skip_intro_prompt(
    position_ms: u64,
    duration_ms: u64,
    chapters: &[NormalizedChapter],
    is_episode: bool,
) -> Option<SkipPrompt> {
    let max_start = intro_chapter_max_start_ms(duration_ms);
    let mut has_intro_chapter = false;

    for ch in chapters {
        let Some((kind, label)) = classify_intro_chapter(&ch.title) else {
            continue;
        };
        let len_ms = ch.end_ms.saturating_sub(ch.start_ms);
        if ch.start_ms > max_start || !(MIN_INTRO_CHAPTER_MS..=MAX_INTRO_CHAPTER_MS).contains(&len_ms) {
            continue;
        }
        has_intro_chapter = true;
        if position_ms >= ch.start_ms && position_ms.saturating_add(INTRO_END_MARGIN_MS) < ch.end_ms {
            let tag = match kind {
                SkipPromptKind::Recap => "recap",
                _ => "intro",
            };
            return Some(SkipPrompt {
                kind,
                label: label.to_string(),
                target_ms: Some(ch.end_ms),
                action_is_next: false,
                key: format!("chapter:{tag}:{}:{}", ch.start_ms, ch.end_ms),
            });
        }
    }

    if !has_intro_chapter
        && is_episode
        && duration_ms >= FALLBACK_EPISODE_MIN_DURATION_MS
        && (FALLBACK_INTRO_START_MS..FALLBACK_INTRO_END_MS).contains(&position_ms)
    {
        let target = position_ms
            .saturating_add(FALLBACK_INTRO_SKIP_MS)
            .min(duration_ms.saturating_sub(FALLBACK_INTRO_TAIL_GUARD_MS));
        if target > position_ms {
            return Some(SkipPrompt {
                kind: SkipPromptKind::Intro,
                label: "Skip Intro".to_string(),
                target_ms: Some(target),
                action_is_next: false,
                key: "fallback:intro".to_string(),
            });
        }
    }

    None
}

/// Detects an active Skip Credits / Next Episode / Up Next prompt when there is
/// a next item queued for continuous playback.
#[allow(clippy::too_many_arguments)]
pub fn detect_skip_credits_or_next_prompt(
    position_ms: u64,
    duration_ms: u64,
    chapters: &[NormalizedChapter],
    is_episode: bool,
    is_external_video: bool,
    has_next: bool,
    next_title: Option<&str>,
) -> Option<SkipPrompt> {
    if !has_next || duration_ms == 0 {
        return None;
    }

    let next_tag = next_title.map(str::trim).unwrap_or("");
    let final_zone_start = duration_ms.saturating_mul(65) / 100;
    let mut has_credits_chapter = false;

    for ch in chapters {
        if ch.start_ms < final_zone_start || !is_credits_chapter(&ch.title) {
            continue;
        }
        has_credits_chapter = true;
        let in_chapter = position_ms >= ch.start_ms
            && (ch.end_ms <= ch.start_ms || position_ms < ch.end_ms);
        if in_chapter {
            let (kind, label) = if is_external_video && !is_episode {
                (SkipPromptKind::UpNextVideo, "Up Next")
            } else {
                (SkipPromptKind::CreditsNextEpisode, "Skip Credits · Next Episode")
            };
            return Some(SkipPrompt {
                kind,
                label: label.to_string(),
                target_ms: None,
                action_is_next: true,
                key: format!("credits:chapter:{}:{next_tag}", ch.start_ms),
            });
        }
    }

    if has_credits_chapter {
        return None;
    }

    let remaining_ms = duration_ms.saturating_sub(position_ms);

    if is_episode {
        let long_ep = duration_ms >= 15 * 60_000
            && position_ms >= 60_000
            && remaining_ms <= 60_000;
        let mid_ep = (4 * 60_000..15 * 60_000).contains(&duration_ms)
            && position_ms >= 30_000
            && remaining_ms <= 30_000;
        if long_ep || mid_ep {
            return Some(SkipPrompt {
                kind: SkipPromptKind::CreditsNextEpisode,
                label: "Next Episode".to_string(),
                target_ms: None,
                action_is_next: true,
                key: format!("credits:fallback:episode:{next_tag}"),
            });
        }
    }

    if is_external_video
        && duration_ms >= 30_000
        && position_ms >= 10_000
        && remaining_ms <= 12_000
    {
        return Some(SkipPrompt {
            kind: SkipPromptKind::UpNextVideo,
            label: "Up Next".to_string(),
            target_ms: None,
            action_is_next: true,
            key: format!("credits:fallback:video:{next_tag}"),
        });
    }

    None
}

/// Evaluates normalized chapters and detects the highest-priority active skip prompt
/// (intro/recap first, then credits/up-next) while excluding any prompt key already dismissed.
#[allow(clippy::too_many_arguments)]
pub fn detect_active_skip_prompt(
    position_ms: u64,
    duration_ms: u64,
    container_chapters: &[player::Chapter],
    discover_chapters: &[VideoChapter],
    is_episode: bool,
    is_external_video: bool,
    has_next: bool,
    next_title: Option<&str>,
    dismissed_keys: &HashSet<String>,
) -> Option<SkipPrompt> {
    if duration_ms == 0 {
        return None;
    }
    let chapters = normalize_chapters(container_chapters, discover_chapters, duration_ms);
    if let Some(prompt) = detect_skip_intro_prompt(position_ms, duration_ms, &chapters, is_episode)
        && !dismissed_keys.contains(&prompt.key)
    {
        return Some(prompt);
    }
    if let Some(prompt) = detect_skip_credits_or_next_prompt(
        position_ms,
        duration_ms,
        &chapters,
        is_episode,
        is_external_video,
        has_next,
        next_title,
    ) && !dismissed_keys.contains(&prompt.key)
    {
        return Some(prompt);
    }
    None
}

/// Filters related Discover videos for continuous auto-play, excluding live
/// streams, blank URLs, URLs already watched in this session, and duplicates.
pub fn filter_unseen_related(
    related: &[DiscoverItem],
    watched_urls: &HashSet<String>,
) -> Vec<DiscoverItem> {
    let mut seen_out: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for item in related {
        let url = item.url.trim();
        if item.is_live || url.is_empty() || watched_urls.contains(url) {
            continue;
        }
        if seen_out.insert(url.to_string()) {
            out.push(item.clone());
        }
    }
    out
}

/// Seek-bar gap positions (fractions of the whole), the same bounds as the web, phone, TV and iOS players:
/// one at each chapter start above 0 (a late first start too), and one at each end that leaves uncovered
/// time before the next start or the end. One chapter or an unknown duration needs no gaps.
pub fn chapter_gap_fractions(chapters: &[NormalizedChapter], duration_ms: u64) -> Vec<f32> {
    if duration_ms == 0 || chapters.len() < 2 {
        return Vec::new();
    }
    let frac = |ms: u64| (ms as f64 / duration_ms as f64) as f32;
    let mut out = Vec::with_capacity(chapters.len() * 2);
    for (idx, ch) in chapters.iter().enumerate() {
        if ch.start_ms > 0 && ch.start_ms < duration_ms {
            out.push(frac(ch.start_ms));
        }
        let next_start = chapters.get(idx + 1).map_or(duration_ms, |n| n.start_ms);
        if ch.end_ms > ch.start_ms && ch.end_ms < duration_ms && ch.end_ms < next_start {
            out.push(frac(ch.end_ms));
        }
    }
    out
}

/// Returns `true` for in-progress job/download notices that should remain
/// visible until cleared by completion or cancellation rather than auto-dismissing.
pub fn is_persistent_notice(message: &str) -> bool {
    let trimmed = message.trim();
    trimmed.starts_with("Saving ")
        || trimmed.starts_with("Queuing ")
        || trimmed.starts_with("Downloading ")
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn chapter_gaps_sit_at_chapter_starts_after_the_first() {
        let ch = |start_ms, end_ms| NormalizedChapter { title: String::new(), start_ms, end_ms };
        let chapters = vec![ch(0, 60_000), ch(60_000, 600_000), ch(600_000, 1_000_000)];
        assert_eq!(chapter_gap_fractions(&chapters, 1_000_000), vec![0.06, 0.6]);
        assert!(chapter_gap_fractions(&chapters[..1], 1_000_000).is_empty());
        assert!(chapter_gap_fractions(&chapters, 0).is_empty());
    }

    #[test]
    fn chapter_bounds_match_the_other_players_for_late_starts_and_uncovered_spans() {
        // Chapters [5,10] and [20,30] in a 40 s title: web, phone, TV and iOS cut at 5, 10, 20 and 30.
        let discover = vec![
            mk_discover_ch("A", 5, Some(10)),
            mk_discover_ch("A again", 5, Some(9)),
            mk_discover_ch("B", 20, Some(30)),
            mk_discover_ch("Past the end", 40, None),
        ];
        let chapters = normalize_chapters(&[], &discover, 40_000);
        assert_eq!(chapters, vec![mk_norm("A", 5_000, 10_000), mk_norm("B", 20_000, 30_000)]);
        assert_eq!(chapter_gap_fractions(&chapters, 40_000), vec![0.125, 0.25, 0.5, 0.75]);

        // An explicit end past the next start is clamped to it, so no gap sits inside the next chapter.
        let overlap = vec![mk_discover_ch("A", 0, Some(25)), mk_discover_ch("B", 20, None)];
        let chapters = normalize_chapters(&[], &overlap, 40_000);
        assert_eq!(chapters, vec![mk_norm("A", 0, 20_000), mk_norm("B", 20_000, 40_000)]);
        assert_eq!(chapter_gap_fractions(&chapters, 40_000), vec![0.5]);
    }

    fn mk_container_ch(title: Option<&str>, start_ms: u64, end_ms: Option<u64>) -> player::Chapter {
        player::Chapter {
            title: title.map(str::to_string),
            performer: None,
            start: Duration::from_millis(start_ms),
            end: end_ms.map(Duration::from_millis),
        }
    }

    fn mk_discover_ch(title: &str, start_sec: u64, end_sec: Option<u64>) -> VideoChapter {
        VideoChapter {
            title: title.to_string(),
            start_sec,
            end_sec,
        }
    }

    fn mk_norm(title: &str, start_ms: u64, end_ms: u64) -> NormalizedChapter {
        NormalizedChapter {
            title: title.to_string(),
            start_ms,
            end_ms,
        }
    }

    #[test]
    fn normalize_chapters_prefers_container_and_fills_missing_ends() {
        let container = vec![
            mk_container_ch(Some("Opening"), 10_000, None),
            mk_container_ch(None, 95_000, None),
        ];
        let discover = vec![mk_discover_ch("Ignored", 0, Some(30))];
        let out = normalize_chapters(&container, &discover, 1_500_000);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0], mk_norm("Opening", 10_000, 95_000));
        assert_eq!(out[1], mk_norm("Chapter 2", 95_000, 1_500_000));
    }

    #[test]
    fn normalize_chapters_converts_discover_when_container_empty() {
        let discover = vec![
            mk_discover_ch("Main", 45, None),
            mk_discover_ch("Intro", 0, None),
            mk_discover_ch("Outro", 580, Some(600)),
        ];
        let out = normalize_chapters(&[], &discover, 600_000);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0], mk_norm("Intro", 0, 45_000));
        assert_eq!(out[1], mk_norm("Main", 45_000, 580_000));
        assert_eq!(out[2], mk_norm("Outro", 580_000, 600_000));
    }

    #[test]
    fn detect_skip_intro_matches_keywords_and_exact_op() {
        let dur = 24 * 60_000;
        let chapters = vec![
            mk_norm("Previously On...", 0, 30_000),
            mk_norm("OP 1", 90_000, 180_000),
            mk_norm("Operation Midnight", 180_000, 240_000),
        ];

        let recap = detect_skip_intro_prompt(5_000, dur, &chapters, true);
        assert_eq!(recap.as_ref().map(|p| p.kind), Some(SkipPromptKind::Recap));
        assert_eq!(recap.as_ref().map(|p| p.label.as_str()), Some("Skip Recap"));
        assert_eq!(recap.as_ref().and_then(|p| p.target_ms), Some(30_000));

        // Within 1500ms of end should hide
        assert!(detect_skip_intro_prompt(29_000, dur, &chapters, true).is_none());

        let op = detect_skip_intro_prompt(100_000, dur, &chapters, true);
        assert_eq!(op.as_ref().map(|p| p.kind), Some(SkipPromptKind::Intro));
        assert_eq!(op.as_ref().map(|p| p.label.as_str()), Some("Skip Intro"));
        assert_eq!(op.as_ref().and_then(|p| p.target_ms), Some(180_000));

        // "Operation Midnight" must NOT trigger "op" match, and fallback is suppressed
        assert!(detect_skip_intro_prompt(190_000, dur, &chapters, true).is_none());
    }

    #[test]
    fn detect_skip_intro_enforces_duration_and_start_bounds() {
        let dur = 20 * 60_000;
        // Too short (< 8s), too long (> 240s), and too late (> 35% of 20m = 420s)
        let chapters = vec![
            mk_norm("Intro", 0, 5_000),
            mk_norm("Opening Theme", 10_000, 300_000),
            mk_norm("Title Sequence", 500_000, 560_000),
        ];
        // None of the invalid chapters should match, and for movies fallback doesn't fire
        assert!(detect_skip_intro_prompt(2_000, dur, &chapters, false).is_none());
        assert!(detect_skip_intro_prompt(20_000, dur, &chapters, false).is_none());
        assert!(detect_skip_intro_prompt(510_000, dur, &chapters, false).is_none());
    }

    #[test]
    fn detect_skip_intro_episode_time_fallback() {
        let dur = 45 * 60_000;
        let at_start = detect_skip_intro_prompt(0, dur, &[], true);
        assert_eq!(at_start.as_ref().map(|x| x.kind), Some(SkipPromptKind::Intro));
        assert_eq!(at_start.as_ref().and_then(|x| x.target_ms), Some(85_000));
        let p = detect_skip_intro_prompt(20_000, dur, &[], true);
        assert_eq!(p.as_ref().map(|x| x.kind), Some(SkipPromptKind::Intro));
        assert_eq!(p.as_ref().map(|x| x.label.as_str()), Some("Skip Intro"));
        assert_eq!(p.as_ref().and_then(|x| x.target_ms), Some(105_000));
        assert!(detect_skip_intro_prompt(95_000, dur, &[], true).is_none());

        // Movies and short episodes (< 12 min) do not trigger fallback
        assert!(detect_skip_intro_prompt(20_000, dur, &[], false).is_none());
        assert!(detect_skip_intro_prompt(20_000, 10 * 60_000, &[], true).is_none());
    }

    #[test]
    fn detect_skip_credits_chapter_and_fallbacks() {
        let dur = 24 * 60_000;
        let chapters = vec![
            mk_norm("Edited Scene", 1_000_000, 1_100_000),
            mk_norm("End Credits", 1_320_000, dur),
        ];

        // No next item -> never shown
        assert!(
            detect_skip_credits_or_next_prompt(1_350_000, dur, &chapters, true, false, false, Some("S01E02"))
                .is_none()
        );

        // "Edited Scene" must not match "ed"
        assert!(
            detect_skip_credits_or_next_prompt(1_050_000, dur, &chapters, true, false, true, Some("S01E02"))
                .is_none()
        );

        // Inside End Credits -> Skip Credits · Next Episode
        let p = detect_skip_credits_or_next_prompt(1_350_000, dur, &chapters, true, false, true, Some("S01E02"));
        assert_eq!(p.as_ref().map(|x| x.kind), Some(SkipPromptKind::CreditsNextEpisode));
        assert_eq!(p.as_ref().map(|x| x.label.as_str()), Some("Skip Credits · Next Episode"));
        assert_eq!(p.as_ref().map(|x| x.action_is_next), Some(true));

        // Long episode fallback (remaining <= 60s)
        let ep_long = detect_skip_credits_or_next_prompt(
            23 * 60_000 + 10_000,
            dur,
            &[],
            true,
            false,
            true,
            Some("Next Ep"),
        );
        assert_eq!(ep_long.as_ref().map(|x| x.label.as_str()), Some("Next Episode"));

        // Mid episode fallback (10m total, remaining <= 30s)
        let ep_mid = detect_skip_credits_or_next_prompt(
            9 * 60_000 + 35_000,
            10 * 60_000,
            &[],
            true,
            false,
            true,
            Some("Next Ep"),
        );
        assert_eq!(ep_mid.as_ref().map(|x| x.label.as_str()), Some("Next Episode"));

        // External video fallback (remaining <= 12s)
        let ext_vid = detect_skip_credits_or_next_prompt(
            50_000,
            60_000,
            &[],
            false,
            true,
            true,
            Some("Related Video"),
        );
        assert_eq!(ext_vid.as_ref().map(|x| x.kind), Some(SkipPromptKind::UpNextVideo));
        assert_eq!(ext_vid.as_ref().map(|x| x.label.as_str()), Some("Up Next"));
        assert_eq!(ext_vid.as_ref().map(|x| x.action_is_next), Some(true));

        // External video with Outro chapter in final 35%
        let ext_ch = vec![mk_norm("Outro", 500_000, 600_000)];
        let ext_outro = detect_skip_credits_or_next_prompt(
            510_000,
            600_000,
            &ext_ch,
            false,
            true,
            true,
            Some("Related Video"),
        );
        assert_eq!(ext_outro.as_ref().map(|x| x.kind), Some(SkipPromptKind::UpNextVideo));
        assert_eq!(ext_outro.as_ref().map(|x| x.label.as_str()), Some("Up Next"));
    }

    #[test]
    fn filter_unseen_related_drops_live_blank_watched_and_duplicates() {
        let mk = |url: &str, live: bool| DiscoverItem {
            url: url.to_string(),
            is_live: live,
            title: url.to_string(),
            ..DiscoverItem::default()
        };
        let related = vec![
            mk("https://youtube.com/watch?v=watched", false),
            mk("https://youtube.com/watch?v=live1", true),
            mk("   ", false),
            mk("https://youtube.com/watch?v=fresh1", false),
            mk("https://youtube.com/watch?v=fresh1", false),
            mk("https://youtube.com/watch?v=fresh2", false),
        ];
        let mut watched = HashSet::new();
        watched.insert("https://youtube.com/watch?v=watched".to_string());
        let out = filter_unseen_related(&related, &watched);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].url, "https://youtube.com/watch?v=fresh1");
        assert_eq!(out[1].url, "https://youtube.com/watch?v=fresh2");
    }

    #[test]
    fn persistent_notice_distinguishes_in_progress_from_completed() {
        assert!(is_persistent_notice("Saving “Movie” to your library…"));
        assert!(is_persistent_notice("Queuing “Track” from peer…"));
        assert!(is_persistent_notice("Downloading “Clip” to Downloads…"));
        assert!(!is_persistent_notice("Saved “Movie” to your library."));
        assert!(!is_persistent_notice("Added to play next"));
        assert!(!is_persistent_notice("Following Creator"));
    }

    #[test]
    fn detect_active_skip_prompt_filters_dismissed_keys() {
        let dur = 24 * 60_000;
        let container = vec![
            mk_container_ch(Some("Opening"), 10_000, Some(95_000)),
            mk_container_ch(Some("End Credits"), 1_320_000, Some(dur)),
        ];
        let mut dismissed = HashSet::new();
        let intro = detect_active_skip_prompt(
            20_000,
            dur,
            &container,
            &[],
            true,
            false,
            true,
            Some("Next Ep"),
            &dismissed,
        )
        .expect("intro prompt");
        assert_eq!(intro.kind, SkipPromptKind::Intro);
        dismissed.insert(intro.key);
        assert!(
            detect_active_skip_prompt(20_000, dur, &container, &[], true, false, true, Some("Next Ep"), &dismissed)
                .is_none()
        );
        let credits = detect_active_skip_prompt(
            1_350_000,
            dur,
            &container,
            &[],
            true,
            false,
            true,
            Some("Next Ep"),
            &dismissed,
        )
        .expect("credits prompt");
        assert_eq!(credits.kind, SkipPromptKind::CreditsNextEpisode);
    }
}
