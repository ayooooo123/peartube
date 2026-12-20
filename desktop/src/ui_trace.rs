//! Opt-in trace of UI state that can change what covers the video picture.
//!
//! Set `PEARTUBE_UI_TRACE=<path>` to append one line per event to `<path>`:
//! `mono_ms=<since first event> unix_ms=<wall clock> pos_ms=<media position or -> <key>=<value>`.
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
}

static TRACE: LazyLock<Option<Mutex<Trace>>> = LazyLock::new(|| {
    let path = std::env::var_os("PEARTUBE_UI_TRACE")?;
    let file = OpenOptions::new().create(true).append(true).open(path).ok()?;
    Some(Mutex::new(Trace { file, start: Instant::now(), last: HashMap::new() }))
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
