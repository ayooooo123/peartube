use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;

use super::{
    AccountWatchHistoryPlan, Entry, VisitedShelf, WatchProgress, load_visited_shelves,
    normalize_imdb_code, normalize_ts_ms, personal_files,
};

// An unstarted copy must not hide progress on another copy of the same title.
pub fn last_of<'a>(rows: impl IntoIterator<Item = &'a WatchProgress>) -> Option<&'a WatchProgress> {
    rows.into_iter().max_by_key(|p| (p.position_ms > 0, p.updated_at, p.position_ms, &p.entry_key))
}

pub fn watch_progress_for<'a>(
    history: &'a HashMap<String, WatchProgress>,
    entry: &Entry,
) -> Option<&'a WatchProgress> {
    entry_row(history, entry, last_watched(history, &entry.id))
}

pub fn entry_row<'a>(
    history: &'a HashMap<String, WatchProgress>,
    entry: &Entry,
    title: Option<&'a WatchProgress>,
) -> Option<&'a WatchProgress> {
    last_of(history.get(&entry.key).into_iter().chain(title)).or_else(|| history.get(&entry.id))
}

// Clip IDs can collide across unrelated files. Only IMDb IDs identify a shared title.
pub fn last_watched<'a>(history: &'a HashMap<String, WatchProgress>, id: &str) -> Option<&'a WatchProgress> {
    normalize_imdb_code(id)?;
    last_of(history.values().filter(|p| p.id == id))
}

// History entries need a fresh stream lookup before playback.
pub const HISTORY_KIND: &str = "history";

pub fn resume_ms(prog: &WatchProgress) -> u64 {
    if prog.duration_ms == 0 || prog.position_ms < 15_000 {
        return 0;
    }
    let ratio = prog.position_ms as f64 / prog.duration_ms as f64;
    if (0.03..0.93).contains(&ratio) { prog.position_ms } else { 0 }
}

/// Snapshot at click time: history can change during stream lookup.
pub struct Place {
    key: String,
    ms: u64,
}

impl Place {
    pub fn of(prog: &WatchProgress) -> Option<Self> {
        let ms = resume_ms(prog);
        (ms > 0).then(|| Self { key: prog.entry_key.clone(), ms })
    }

    pub fn start(place: Option<&Self>, entry: &Entry) -> (u64, bool) {
        place.map_or((0, false), |p| (p.ms, p.key != entry.key))
    }

    // TVs cannot validate the saved position against a different copy's duration.
    pub fn on_tv(place: Option<&Self>, entry: &Entry) -> u64 {
        let (ms, other_copy) = Self::start(place, entry);
        if other_copy { 0 } else { ms }
    }
}

pub(super) fn normalize_loaded_watch_history(
    raw: HashMap<String, WatchProgress>,
) -> HashMap<String, WatchProgress> {
    let mut out: HashMap<String, WatchProgress> = HashMap::with_capacity(raw.len());
    for (map_key, mut prog) in raw {
        let key = prog.entry_key.trim();
        let canonical = if key.is_empty() { map_key.trim() } else { key };
        if canonical.is_empty() {
            continue;
        }
        prog.updated_at = normalize_ts_ms(prog.updated_at);
        if out.get(canonical).is_some_and(|cur| cur.updated_at > prog.updated_at) {
            continue;
        }
        if prog.id.trim().is_empty() {
            prog.id = map_key.trim().to_string();
        }
        if prog.entry_key != canonical {
            prog.entry_key = canonical.to_string();
        }
        out.insert(prog.entry_key.clone(), prog);
    }
    out
}

pub(super) fn load_watch_history(dir: &Path) -> HashMap<String, WatchProgress> {
    normalize_loaded_watch_history(personal_files::load_file(&dir.join("watch-history.json")).unwrap_or_default())
}

pub(super) fn save_watch_history(dir: &Path, map: &HashMap<String, WatchProgress>) {
    let _ = personal_files::save_file(&dir.join("watch-history.json"), map);
}

// Do not overwrite or remove progress recorded after the sync snapshot.
pub(super) fn apply_watch_plan(
    history: &mut HashMap<String, WatchProgress>,
    plan: AccountWatchHistoryPlan,
    sent: &Value,
) -> bool {
    let mut changed = false;
    for item in plan.put {
        if item.entry_key.is_empty() || item.duration_ms == 0 {
            continue;
        }
        let updated_at = normalize_ts_ms(item.updated_at);
        if history.get(&item.entry_key).is_some_and(|cur| normalize_ts_ms(cur.updated_at) > updated_at) {
            continue;
        }
        let prev = history
            .get(&item.entry_key)
            .or_else(|| (!item.id.is_empty()).then(|| history.get(&item.id)).flatten())
            .or_else(|| last_watched(history, &item.id));
        let progress = WatchProgress {
            entry_key: item.entry_key,
            id: item.id,
            position_ms: item.position_ms,
            duration_ms: item.duration_ms,
            updated_at,
            title: prev.and_then(|p| p.title.clone()),
            media_type: prev.and_then(|p| p.media_type.clone()),
            genres: prev.map(|p| p.genres.clone()).unwrap_or_default(),
            year: prev.and_then(|p| p.year),
        };
        if !progress.id.is_empty() && progress.id != progress.entry_key {
            history.remove(&progress.id);
        }
        history.insert(progress.entry_key.clone(), progress);
        changed = true;
    }
    for key in plan.remove {
        if history.get(&key).is_some_and(|p| personal_files::unchanged(sent, &key, p.updated_at)) {
            history.remove(&key);
            changed = true;
        }
    }
    changed
}

pub(super) fn add_saved_history(dir: &Path, watch: &mut HashMap<String, WatchProgress>, shelves: &mut Vec<VisitedShelf>) {
    for (key, progress) in load_watch_history(dir) {
        if watch.get(&key).is_none_or(|cur| cur.updated_at < progress.updated_at) {
            watch.insert(key, progress);
        }
    }
    for shelf in load_visited_shelves(dir) {
        if !shelves.iter().any(|s| s.peer.eq_ignore_ascii_case(&shelf.peer)) {
            shelves.push(shelf);
        }
    }
}
