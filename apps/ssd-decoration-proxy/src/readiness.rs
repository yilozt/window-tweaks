//! Readiness marker shared with the Shell extension (`sessionStatus.js`).

use std::{
    env, fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

/// The Shell extension writes this file and refreshes it every 30 s. A stale
/// file (the Shell or the extension died) is treated as "no extension", so
/// clients keep CSD instead of losing their decorations.
const READY_NAME: &str = "ssd-frame-shell-ready";
const READY_MAX_AGE: Duration = Duration::from_secs(90);

/// The readiness marker. A test shell can point it elsewhere so a devkit
/// Shell that shares the login runtime does not make the real session proxy
/// believe the real extension loaded.
fn ready_path() -> Option<PathBuf> {
    if let Some(path) = env::var_os("SSD_FRAME_READY_PATH").filter(|path| !path.is_empty()) {
        return Some(PathBuf::from(path));
    }
    let dir = env::var_os("XDG_RUNTIME_DIR")?;
    Some(Path::new(&dir).join(READY_NAME))
}

pub(crate) fn shell_ready() -> bool {
    match env::var_os("SSD_DECORATION_REQUIRE_SHELL") {
        Some(value) if value == "0" => return true,
        _ => {}
    }
    let Some(path) = ready_path() else {
        return false;
    };
    let Ok(modified) = fs::metadata(&path).and_then(|meta| meta.modified()) else {
        return false;
    };
    SystemTime::now()
        .duration_since(modified)
        .map(|age| age < READY_MAX_AGE)
        .unwrap_or(false)
}
