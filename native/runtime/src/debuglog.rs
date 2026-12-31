//! Optional non-blocking diagnostic log for engine failure investigation.
//!
//! The JS host discards engine stderr so model output or accidental secrets are
//! never exposed. When `CONVERSE_DEBUG_LOG` is enabled (`1` or `true`), this
//! module writes timestamped breadcrumbs to `<state>/logs/engine-debug.log` on a
//! dedicated background thread via a bounded channel. Callers—including
//! real-time audio callbacks—never block on disk I/O and drop records if the
//! queue fills. Log output is capped at `MAX_LOG_BYTES`.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, SyncSender};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

const QUEUE_CAPACITY: usize = 256;
const MAX_LOG_BYTES: u64 = 4 * 1024 * 1024;

static SENDER: OnceLock<SyncSender<String>> = OnceLock::new();
static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

fn env_enabled() -> bool {
    std::env::var("CONVERSE_DEBUG_LOG")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true"))
        .unwrap_or(false)
}

fn format_line(prefix: &str, line: &str) -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    if prefix.is_empty() {
        format!("{}.{:0>3} {}\n", now.as_secs(), now.subsec_millis(), line)
    } else {
        format!(
            "{}.{:0>3} [{}] {}\n",
            now.as_secs(),
            now.subsec_millis(),
            prefix,
            line
        )
    }
}

fn open_log_file(path: &Path) -> Option<(File, u64)> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).ok()?;
    }
    let existing_len = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let mut opts = OpenOptions::new();
    opts.create(true).write(true);
    let written = if existing_len >= MAX_LOG_BYTES {
        opts.truncate(true);
        0
    } else {
        opts.append(true);
        existing_len
    };
    let file = opts.open(path).ok()?;
    Some((file, written))
}

pub fn init() {
    if !env_enabled() {
        return;
    }
    let Ok(state) = crate::paths::state_dir() else {
        return;
    };
    let path = state.join("logs").join("engine-debug.log");
    let Some((mut file, mut written)) = open_log_file(&path) else {
        eprintln!("converse debuglog: cannot open {path:?}");
        return;
    };
    let (tx, rx) = mpsc::sync_channel::<String>(QUEUE_CAPACITY);
    let _ = LOG_PATH.set(path);
    if SENDER.set(tx).is_err() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("converse-debuglog".into())
        .spawn(move || {
            let mut capped = false;
            while let Ok(entry) = rx.recv() {
                if capped {
                    continue;
                }
                let bytes = entry.as_bytes();
                if written.saturating_add(bytes.len() as u64) > MAX_LOG_BYTES {
                    let notice = format_line("", "=== debuglog capped at 4 MiB ===");
                    let _ = file.write_all(notice.as_bytes());
                    let _ = file.flush();
                    capped = true;
                    continue;
                }
                if file.write_all(bytes).is_ok() {
                    written = written.saturating_add(bytes.len() as u64);
                    let _ = file.flush();
                }
            }
        });
    log(&format!(
        "=== debuglog initialized (pid {}) ===",
        std::process::id()
    ));
}

#[inline]
pub fn enabled() -> bool {
    SENDER.get().is_some()
}

pub fn log(line: &str) {
    let Some(tx) = SENDER.get() else {
        return;
    };
    let _ = tx.try_send(format_line("", line));
}

#[cfg(feature = "native-audio")]
pub fn log_audio(line: &str) {
    let Some(tx) = SENDER.get() else {
        return;
    };
    let _ = tx.try_send(format_line("ve-audio", line));
}

#[macro_export]
macro_rules! cdebug {
    ($($arg:tt)*) => {
        if $crate::debuglog::enabled() {
            $crate::debuglog::log(&format!($($arg)*));
        }
    };
}

/// Install a panic hook that persists the panic plus a backtrace to the debug log
/// before restoring the default stderr behavior.
pub fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(path) = LOG_PATH.get() {
            let thread = std::thread::current();
            let name = thread.name().unwrap_or("<unnamed>");
            let location = info
                .location()
                .map(|l| l.to_string())
                .unwrap_or_else(|| "<unknown>".into());
            let payload = info
                .payload()
                .downcast_ref::<&str>()
                .map(|s| (*s).to_string())
                .or_else(|| info.payload().downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "<non-string panic payload>".into());
            let entry = format!(
                "{}{}",
                format_line(
                    "",
                    &format!("PANIC thread={name:?} at {location}: {payload}")
                ),
                format_line(
                    "",
                    &format!(
                        "PANIC-BACKTRACE\n{}",
                        std::backtrace::Backtrace::force_capture()
                    )
                )
            );
            // Write directly on panic so the record hits disk even if the process
            // aborts before the background writer thread drains its channel.
            if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
                let _ = file.write_all(entry.as_bytes());
                let _ = file.flush();
            }
        }
        default_hook(info);
    }));
}
