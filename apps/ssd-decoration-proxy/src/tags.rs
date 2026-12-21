//! Runtime window tag map shared with the Shell extension.
//!
//! GNOME Shell 49+ exposes `xdg_toplevel_tag_manager_v1`, so the proxy can
//! attach the tag directly to the toplevel. GNOME Shell 46-48 has no such
//! protocol. For those versions the proxy publishes the same decisions in a
//! secure runtime file, keyed by the client PID from `SO_PEERCRED` plus the
//! toplevel `app_id`, title and geometry, and the extension matches them to
//! `Meta.Window` objects.
//!
//! Each proxy process owns one `<pid>.json` file under
//! `<runtime-dir>/ssd-frame-tags/` (or next to `SSD_FRAME_READY_PATH` in a
//! test shell), written atomically through a temporary file.

use std::{
    collections::BTreeMap,
    env, fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use crate::debugln;

const TAGS_DIR_NAME: &str = "ssd-frame-tags";
const DOCUMENT_VERSION: u32 = 1;

/// One live toplevel published for the fallback tag lookup.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Entry {
    client: u64,
    win: u64,
    pid: u32,
    app_id: Option<String>,
    title: Option<String>,
    geometry: Option<[i32; 4]>,
    tag: String,
}

#[derive(Default)]
struct Inner {
    entries: BTreeMap<(u64, u64), Entry>,
    last_document: String,
}

/// Shared writer for one proxy process. Cloned into every client thread.
#[derive(Clone)]
pub(crate) struct TagPublisher {
    inner: Arc<Mutex<Inner>>,
    path: Option<PathBuf>,
    proxy_pid: u32,
    enabled: bool,
}

impl TagPublisher {
    pub(crate) fn new() -> Self {
        let enabled = env::var_os("SSD_DECORATION_NO_TAG").is_none();
        let proxy_pid = std::process::id();
        let path = if enabled {
            state_dir().map(|dir| {
                let dir = dir.join(TAGS_DIR_NAME);
                cleanup_stale(&dir, proxy_pid);
                dir.join(format!("{proxy_pid}.json"))
            })
        } else {
            None
        };
        Self {
            inner: Arc::new(Mutex::new(Inner::default())),
            path,
            proxy_pid,
            enabled,
        }
    }

    pub(crate) fn client_guard(&self, client: u64) -> ClientGuard {
        ClientGuard {
            publisher: self.clone(),
            client,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn set_entry(
        &self,
        client: u64,
        win: u64,
        pid: u32,
        app_id: Option<&str>,
        title: Option<&str>,
        geometry: Option<[i32; 4]>,
        tag: Option<&str>,
    ) {
        if !self.enabled || client == 0 || win == 0 || pid == 0 {
            return;
        }
        let entry = tag.filter(|tag| !tag.is_empty()).map(|tag| Entry {
            client,
            win,
            pid,
            app_id: app_id.map(str::to_owned),
            title: title.map(str::to_owned),
            geometry,
            tag: tag.to_string(),
        });
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = (client, win);
        if inner.entries.get(&key) == entry.as_ref() {
            return;
        }
        match entry {
            Some(entry) => {
                inner.entries.insert(key, entry);
            }
            None => {
                inner.entries.remove(&key);
            }
        }
        self.flush_locked(&mut inner);
    }

    pub(crate) fn remove(&self, client: u64, win: u64) {
        if !self.enabled || client == 0 || win == 0 {
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.entries.remove(&(client, win)).is_none() {
            return;
        }
        self.flush_locked(&mut inner);
    }

    fn remove_client(&self, client: u64) {
        if !self.enabled || client == 0 {
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let before = inner.entries.len();
        inner.entries.retain(|(owner, _), _| *owner != client);
        if inner.entries.len() == before {
            return;
        }
        self.flush_locked(&mut inner);
    }

    fn flush_locked(&self, inner: &mut Inner) {
        let Some(path) = &self.path else {
            return;
        };
        let document = serialize(self.proxy_pid, &inner.entries);
        if document == inner.last_document {
            return;
        }
        match write_atomic(path, document.as_bytes()) {
            Ok(()) => inner.last_document = document,
            Err(error) => debugln!("[tags] could not write {}: {error}", path.display()),
        }
    }
}

/// Removes every entry a disconnected client published.
pub(crate) struct ClientGuard {
    publisher: TagPublisher,
    client: u64,
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        self.publisher.remove_client(self.client);
    }
}

fn state_dir() -> Option<PathBuf> {
    if let Some(path) = env::var_os("SSD_FRAME_READY_PATH").filter(|path| !path.is_empty()) {
        return Path::new(&path).parent().map(Path::to_path_buf);
    }
    let dir = env::var_os("XDG_RUNTIME_DIR").filter(|dir| !dir.is_empty())?;
    Some(PathBuf::from(dir))
}

fn cleanup_stale(dir: &Path, current_pid: u32) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
            continue;
        };
        let Ok(pid) = stem.parse::<u32>() else {
            continue;
        };
        if pid == current_pid || Path::new(&format!("/proc/{pid}")).exists() {
            continue;
        }
        let _ = fs::remove_file(path);
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    file.write_all(bytes)?;
    file.flush()?;
    drop(file);
    fs::rename(&tmp, path)
}

fn serialize(proxy_pid: u32, entries: &BTreeMap<(u64, u64), Entry>) -> String {
    let mut out =
        format!("{{\"version\":{DOCUMENT_VERSION},\"proxy_pid\":{proxy_pid},\"entries\":[");
    for (index, entry) in entries.values().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"client\":");
        out.push_str(&entry.client.to_string());
        out.push_str(",\"win\":");
        out.push_str(&entry.win.to_string());
        out.push_str(",\"pid\":");
        out.push_str(&entry.pid.to_string());
        out.push_str(",\"app_id\":");
        out.push_str(&json_string_option(entry.app_id.as_deref()));
        out.push_str(",\"title\":");
        out.push_str(&json_string_option(entry.title.as_deref()));
        out.push_str(",\"geometry\":");
        match entry.geometry {
            Some([x, y, w, h]) => out.push_str(&format!("[{x},{y},{w},{h}]")),
            None => out.push_str("null"),
        }
        out.push_str(",\"tag\":");
        out.push_str(&json_string(&entry.tag));
        out.push('}');
    }
    out.push_str("]}\n");
    out
}

fn json_string_option(value: Option<&str>) -> String {
    value.map(json_string).unwrap_or_else(|| "null".into())
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for character in value.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < ' ' => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialized_entries_are_stable_and_escape_strings() {
        let mut entries = BTreeMap::new();
        entries.insert(
            (2, 3),
            Entry {
                client: 2,
                win: 3,
                pid: 42,
                app_id: Some("org.example.App".into()),
                title: Some("quote \" slash \\ newline\n".into()),
                geometry: Some([0, 0, 420, 260]),
                tag: "ssd-frame:ssd".into(),
            },
        );
        let document = serialize(123, &entries);
        assert!(document.starts_with("{\"version\":1,\"proxy_pid\":123,\"entries\":["));
        assert!(document.contains("\"client\":2,\"win\":3,\"pid\":42"));
        assert!(document.contains("\"app_id\":\"org.example.App\""));
        assert!(document.contains("\"title\":\"quote \\\" slash \\\\ newline\\n\""));
        assert!(document.contains("\"geometry\":[0,0,420,260]"));
        assert!(document.contains("\"tag\":\"ssd-frame:ssd\""));
    }

    #[test]
    fn missing_fields_serialize_as_null() {
        let mut entries = BTreeMap::new();
        entries.insert(
            (1, 1),
            Entry {
                client: 1,
                win: 1,
                pid: 7,
                app_id: None,
                title: None,
                geometry: None,
                tag: "ssd-frame:none".into(),
            },
        );
        let document = serialize(9, &entries);
        assert!(document.contains("\"app_id\":null,\"title\":null,\"geometry\":null"));
        assert!(document.ends_with("]}\n"));
    }
}
