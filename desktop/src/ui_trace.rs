//! Opt-in trace of UI state that can change what covers the video picture.
//!
//! Set `PEARTUBE_UI_TRACE=<path>` to append one line per event to `<path>`:
//! `mono_ms=<since first event> unix_ms=<wall clock> pos_ms=<media position or -> <key>=<value>`.
//! While set, `heartbeat` adds `hb=1 overlay=<..> controls_drawn=<..>` at most once
//! per second so a steady stretch still proves the trace was live.
//! The variable is read once; when unset every call returns after one
//! `LazyLock` load and formats nothing.

use std::collections::HashMap;
use std::fmt::Display;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct Trace {
    file: File,
    start: Instant,
    last: HashMap<&'static str, String>,
    last_hb: Option<Instant>,
}

const HEARTBEAT: Duration = Duration::from_secs(1);

static TRACE: LazyLock<Option<Mutex<Trace>>> = LazyLock::new(|| {
    let path = std::env::var_os("PEARTUBE_UI_TRACE")?;
    let file = OpenOptions::new().create(true).append(true).open(path).ok()?;
    Some(Mutex::new(Trace { file, start: Instant::now(), last: HashMap::new(), last_hb: None }))
});

fn trace() -> Option<&'static Mutex<Trace>> {
    TRACE.as_ref()
}

pub fn enabled() -> bool {
    trace().is_some()
}

impl Trace {
    fn write(&mut self, pos: Option<Duration>, key: &str, value: &dyn Display) {
        let mono = self.start.elapsed().as_secs_f64() * 1e3;
        let unix = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1e3;
        let line = match pos {
            Some(pos) => format!("mono_ms={mono:.3} unix_ms={unix:.3} pos_ms={} {key}={value}\n", pos.as_millis()),
            None => format!("mono_ms={mono:.3} unix_ms={unix:.3} pos_ms=- {key}={value}\n"),
        };
        // One unbuffered append per line keeps the trace intact if the app dies mid-flash.
        let _ = self.file.write_all(line.as_bytes());
    }
}

/// Logs every call.
pub fn event(key: &str, value: impl Display, pos: Option<Duration>) {
    if let Some(trace) = trace()
        && let Ok(mut trace) = trace.lock()
    {
        trace.write(pos, key, &value);
    }
}

/// Logs `hb=1` with the last logged overlay/controls_drawn state, at most once per second.
pub fn heartbeat(pos: Option<Duration>) {
    if let Some(trace) = trace()
        && let Ok(mut trace) = trace.lock()
    {
        let now = Instant::now();
        if trace.last_hb.is_some_and(|t| now.duration_since(t) < HEARTBEAT) {
            return;
        }
        trace.last_hb = Some(now);
        let overlay = trace.last.get("overlay").map_or("-", String::as_str);
        let controls = trace.last.get("controls_drawn").map_or("-", String::as_str);
        let value = format!("1 overlay={overlay} controls_drawn={controls}");
        trace.write(pos, "hb", &value);
    }
}

/// Logs only when `value` differs from the last value logged for `key`.
pub fn state(key: &'static str, value: impl Display, pos: Option<Duration>) {
    if let Some(trace) = trace()
        && let Ok(mut trace) = trace.lock()
    {
        let value = value.to_string();
        if trace.last.get(key) != Some(&value) {
            trace.write(pos, key, &value);
            trace.last.insert(key, value);
        }
    }
}
