//! Shared opt-in diagnostic sink for `ve-audio`.
//!
//! The runtime registers a single non-blocking sink at startup when debug
//! logging is enabled; when unset, `log` is a no-op with zero allocation.

use std::sync::OnceLock;

static SINK: OnceLock<fn(&str)> = OnceLock::new();

pub fn set_sink(sink: fn(&str)) {
    let _ = SINK.set(sink);
}

#[inline]
pub fn enabled() -> bool {
    SINK.get().is_some()
}

#[inline]
pub fn log(line: &str) {
    if let Some(sink) = SINK.get() {
        sink(line);
    }
}

#[macro_export]
macro_rules! vdebug {
    ($($arg:tt)*) => {
        if $crate::debuglog::enabled() {
            $crate::debuglog::log(&format!($($arg)*));
        }
    };
}
