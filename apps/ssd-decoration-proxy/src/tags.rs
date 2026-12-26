//! Runtime window tag channel shared with the Shell extension.
//!
//! GNOME Shell 49+ exposes `xdg_toplevel_tag_manager_v1`, so the proxy
//! attaches the tag directly to the toplevel. GNOME Shell 46-48 has no such
//! protocol. The extension passes a connected file descriptor to the proxy
//! when it spawns it (`SSD_FRAME_TAG_FD`) on every version; the proxy writes
//! newline-delimited JSON frames with the live entries, supplying tags on
//! 46-48 and client PID/toplevel metadata on 49+ (where Mutter reports the
//! proxy's PID for the proxied Wayland surface). Wayland entries identify a
//! client by PID from `SO_PEERCRED` and carry the toplevel `app_id`, title and
//! geometry; X11 helper entries identify a window by its XID (`win`) and
//! publish `pid: 0` with null metadata.
//!
//! Entries stay in memory here. A dedicated writer thread coalesces changes
//! and writes full or incremental frames, so a blocked or closed channel
//! never stalls a Wayland client thread.

use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    fs::File,
    io::Write,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
    },
    thread,
};

use crate::debugln;

const FRAME_VERSION: u32 = 1;
const TAG_FD_ENV: &str = "SSD_FRAME_TAG_FD";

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
    dirty: BTreeSet<(u64, u64)>,
}

/// Shared publisher for one proxy process. Cloned into every client thread.
#[derive(Clone)]
pub(crate) struct TagPublisher {
    inner: Arc<Mutex<Inner>>,
    wake: Option<Arc<OwnedFd>>,
    waiters: Arc<Mutex<Vec<SyncSender<()>>>>,
    broken: Arc<AtomicBool>,
    enabled: bool,
}

impl TagPublisher {
    pub(crate) fn new() -> Self {
        if env::var_os("SSD_DECORATION_NO_TAG").is_some() {
            return Self::disabled();
        }
        let fd = env::var(TAG_FD_ENV)
            .ok()
            .and_then(|value| value.trim().parse::<i32>().ok())
            .filter(|fd| *fd > 2);
        Self::from_fd(fd)
    }

    fn disabled() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner::default())),
            wake: None,
            waiters: Arc::new(Mutex::new(Vec::new())),
            broken: Arc::new(AtomicBool::new(false)),
            enabled: false,
        }
    }

    fn from_fd(fd: Option<i32>) -> Self {
        let mut publisher = Self::disabled();
        let Some(fd) = fd else {
            return publisher;
        };
        let inner = publisher.inner.clone();
        let waiters = publisher.waiters.clone();
        let broken = publisher.broken.clone();
        if let Some(wake) = spawn_writer(fd, std::process::id(), inner, waiters, broken) {
            publisher.wake = Some(wake);
            publisher.enabled = true;
        } else {
            publisher.broken.store(true, Ordering::Release);
        }
        publisher
    }

    pub(crate) fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub(crate) fn is_broken(&self) -> bool {
        self.broken.load(Ordering::Acquire)
    }

    /// Waits briefly for queued frames to be written. Used only for graceful
    /// shutdown so removals reach the extension before the process exits; a
    /// blocked or closed channel must never stall the caller indefinitely.
    pub(crate) fn flush(&self) {
        if !self.enabled || self.is_broken() {
            return;
        }
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(ack_tx);
        self.notify();
        let _ = ack_rx.recv_timeout(std::time::Duration::from_millis(200));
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
        self.apply_entry((client, win), entry);
    }

    /// Publishes one X11-helper entry keyed by the window XID. X11 entries do
    /// not carry wayland-style PID/app-id/title/geometry metadata.
    pub(crate) fn set_xid_entry(&self, client: u64, win: u64, tag: Option<&str>) {
        if !self.enabled || client == 0 || win == 0 {
            return;
        }
        let entry = tag.filter(|tag| !tag.is_empty()).map(|tag| Entry {
            client,
            win,
            pid: 0,
            app_id: None,
            title: None,
            geometry: None,
            tag: tag.to_string(),
        });
        self.apply_entry((client, win), entry);
    }

    fn apply_entry(&self, key: (u64, u64), entry: Option<Entry>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match entry {
            Some(entry) => {
                if inner.entries.get(&key) == Some(&entry) {
                    return;
                }
                inner.entries.insert(key, entry);
            }
            None => {
                if inner.entries.remove(&key).is_none() {
                    return;
                }
            }
        }
        inner.dirty.insert(key);
        drop(inner);
        self.notify();
    }

    pub(crate) fn remove(&self, client: u64, win: u64) {
        if !self.enabled || client == 0 || win == 0 {
            return;
        }
        let key = (client, win);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.entries.remove(&key).is_none() {
            return;
        }
        inner.dirty.insert(key);
        drop(inner);
        self.notify();
    }

    fn remove_client(&self, client: u64) {
        if !self.enabled || client == 0 {
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let removed: Vec<(u64, u64)> = inner
            .entries
            .keys()
            .filter(|(owner, _)| *owner == client)
            .copied()
            .collect();
        if removed.is_empty() {
            return;
        }
        for key in removed {
            inner.entries.remove(&key);
            inner.dirty.insert(key);
        }
        drop(inner);
        self.notify();
    }

    fn notify(&self) {
        if let Some(wake) = &self.wake {
            // A pending byte is enough: the writer drains every dirty key.
            let _ = uapi::write(wake.as_raw_fd(), &1u8);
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

fn spawn_writer(
    fd: i32,
    proxy_pid: u32,
    inner: Arc<Mutex<Inner>>,
    waiters: Arc<Mutex<Vec<SyncSender<()>>>>,
    broken: Arc<AtomicBool>,
) -> Option<Arc<OwnedFd>> {
    // The supervisor transfers ownership of the connected socket to this
    // process; the writer thread closes it when the channel breaks.
    let file = unsafe { File::from_raw_fd(fd) };
    let (wake_rx, wake_tx) = match uapi::pipe2(uapi::c::O_CLOEXEC | uapi::c::O_NONBLOCK) {
        Ok(pair) => pair,
        Err(error) => {
            debugln!("[tags] could not create tag wake pipe: {error}");
            return None;
        }
    };
    let spawned = thread::Builder::new()
        .name("tag-writer".into())
        .spawn(move || writer_loop(file, proxy_pid, inner, waiters, broken, wake_rx.into()));
    match spawned {
        Ok(_) => Some(Arc::new(wake_tx.into())),
        Err(error) => {
            debugln!("[tags] could not start tag writer: {error}");
            None
        }
    }
}

fn take_waiters(waiters: &Mutex<Vec<SyncSender<()>>>) -> Vec<SyncSender<()>> {
    waiters
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .drain(..)
        .collect()
}

fn acknowledge_waiters(pending: Vec<SyncSender<()>>) {
    for waiter in pending {
        let _ = waiter.send(());
    }
}

fn drain_wake(fd: i32) {
    let mut buffer = [0u8; 64];
    loop {
        match uapi::read(fd, &mut buffer) {
            Ok([]) => break,
            Ok(_) => continue,
            Err(error) if error == uapi::Errno(uapi::c::EINTR) => continue,
            Err(_) => break,
        }
    }
}

struct FrameBatch {
    full: bool,
    entries: Vec<Entry>,
    removed: Vec<(u64, u64)>,
}

fn writer_loop(
    mut file: File,
    proxy_pid: u32,
    inner: Arc<Mutex<Inner>>,
    waiters: Arc<Mutex<Vec<SyncSender<()>>>>,
    broken: Arc<AtomicBool>,
    wake_rx: OwnedFd,
) {
    let socket_fd = file.as_raw_fd();
    let wake_fd = wake_rx.as_raw_fd();
    let mut sent_full = false;
    let mut last: BTreeMap<(u64, u64), Entry> = BTreeMap::new();
    loop {
        let mut fds = [
            uapi::c::pollfd {
                fd: socket_fd,
                events: 0,
                revents: 0,
            },
            uapi::c::pollfd {
                fd: wake_fd,
                events: uapi::c::POLLIN,
                revents: 0,
            },
        ];
        match uapi::poll(&mut fds, -1) {
            Ok(_) => {}
            Err(error) if error == uapi::Errno(uapi::c::EINTR) => continue,
            Err(_) => {
                broken.store(true, Ordering::Release);
                break;
            }
        }
        if fds[0].revents & (uapi::c::POLLHUP | uapi::c::POLLERR | uapi::c::POLLNVAL) != 0 {
            broken.store(true, Ordering::Release);
            break;
        }
        let wake_readable = fds[1].revents & uapi::c::POLLIN != 0;
        let wake_closed =
            fds[1].revents & (uapi::c::POLLHUP | uapi::c::POLLERR | uapi::c::POLLNVAL) != 0;
        if !wake_readable && !wake_closed {
            continue;
        }
        if wake_readable {
            drain_wake(wake_fd);
            // Waiters registered before this batch are acknowledged after the
            // frame is written; a later flush uses its own wake byte.
            let pending_waiters = take_waiters(&waiters);
            let batch = {
                let mut inner = inner.lock().unwrap_or_else(|e| e.into_inner());
                if !sent_full {
                    if inner.entries.is_empty() {
                        inner.dirty.clear();
                        None
                    } else {
                        let entries: Vec<Entry> = inner.entries.values().cloned().collect();
                        inner.dirty.clear();
                        Some(FrameBatch {
                            full: true,
                            entries,
                            removed: Vec::new(),
                        })
                    }
                } else {
                    let dirty = std::mem::take(&mut inner.dirty);
                    let mut entries = Vec::new();
                    let mut removed = Vec::new();
                    for key in dirty {
                        match inner.entries.get(&key) {
                            Some(entry) => {
                                if last.get(&key) != Some(entry) {
                                    entries.push(entry.clone());
                                }
                            }
                            None => {
                                if last.contains_key(&key) {
                                    removed.push(key);
                                }
                            }
                        }
                    }
                    if entries.is_empty() && removed.is_empty() {
                        None
                    } else {
                        Some(FrameBatch {
                            full: false,
                            entries,
                            removed,
                        })
                    }
                }
            };
            if let Some(batch) = batch {
                let frame = serialize_frame(proxy_pid, batch.full, &batch.entries, &batch.removed);
                if file.write_all(frame.as_bytes()).is_err() {
                    // The extension went away or the socket was closed: record
                    // the failure so channel users can restore and exit.
                    broken.store(true, Ordering::Release);
                    break;
                }
                if batch.full {
                    for entry in batch.entries {
                        last.insert((entry.client, entry.win), entry);
                    }
                    sent_full = true;
                } else {
                    for key in batch.removed {
                        last.remove(&key);
                    }
                    for entry in batch.entries {
                        last.insert((entry.client, entry.win), entry);
                    }
                }
            }
            acknowledge_waiters(pending_waiters);
        }
        if wake_closed {
            break;
        }
    }
}

fn serialize_frame(
    proxy_pid: u32,
    full: bool,
    entries: &[Entry],
    removed: &[(u64, u64)],
) -> String {
    let mut out = format!(
        "{{\"version\":{FRAME_VERSION},\"proxy_pid\":{proxy_pid},\"full\":{full},\"entries\":["
    );
    for (index, entry) in entries.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        serialize_entry(&mut out, entry);
    }
    out.push(']');
    if !full {
        out.push_str(",\"removed\":[");
        for (index, (client, win)) in removed.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            out.push_str(&format!("[{client},{win}]"));
        }
        out.push(']');
    }
    out.push_str("}\n");
    out
}

fn serialize_entry(out: &mut String, entry: &Entry) {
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
    use {
        super::*,
        std::{
            io::{BufRead, BufReader},
            os::{fd::IntoRawFd, unix::net::UnixStream},
            time::Duration,
        },
    };

    fn entry() -> Entry {
        Entry {
            client: 2,
            win: 3,
            pid: 42,
            app_id: Some("org.example.App".into()),
            title: Some("quote \" slash \\ newline\n".into()),
            geometry: Some([0, 0, 420, 260]),
            tag: "ssd-frame:ssd".into(),
        }
    }

    #[test]
    fn full_frame_contains_version_and_escaped_entries() {
        let document = serialize_frame(123, true, &[entry()], &[]);
        assert!(
            document.starts_with("{\"version\":1,\"proxy_pid\":123,\"full\":true,\"entries\":[")
        );
        assert!(document.contains("\"client\":2,\"win\":3,\"pid\":42"));
        assert!(document.contains("\"app_id\":\"org.example.App\""));
        assert!(document.contains("\"title\":\"quote \\\" slash \\\\ newline\\n\""));
        assert!(document.contains("\"geometry\":[0,0,420,260]"));
        assert!(document.contains("\"tag\":\"ssd-frame:ssd\""));
        assert!(!document.contains("\"removed\""));
        assert!(document.ends_with("]}\n"));
    }

    #[test]
    fn missing_fields_serialize_as_null() {
        let mut missing = entry();
        missing.app_id = None;
        missing.title = None;
        missing.geometry = None;
        missing.tag = "ssd-frame:none".into();
        let document = serialize_frame(9, true, &[missing], &[]);
        assert!(document.contains("\"app_id\":null,\"title\":null,\"geometry\":null"));
        assert!(document.ends_with("]}\n"));
    }

    #[test]
    fn writer_emits_full_then_incremental_frames() {
        let (reader, writer) = UnixStream::pair().unwrap();
        reader
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let publisher = TagPublisher::from_fd(Some(writer.into_raw_fd()));
        publisher.set_entry(
            2,
            3,
            42,
            Some("org.example.App"),
            Some("Example"),
            Some([0, 0, 100, 100]),
            Some("ssd-frame:ssd"),
        );
        let mut lines = BufReader::new(reader).lines();
        let first = lines.next().unwrap().unwrap();
        assert!(first.contains("\"full\":true"));
        assert!(first.contains("\"win\":3"));
        publisher.remove(2, 3);
        let second = lines.next().unwrap().unwrap();
        assert!(second.contains("\"full\":false"));
        assert!(second.contains("\"entries\":[]"));
        assert!(second.contains("\"removed\":[[2,3]]"));
        drop(publisher);
        assert!(lines.next().is_none());
    }

    #[test]
    fn flush_waits_for_pending_entry_and_removal_frames() {
        let (reader, writer) = UnixStream::pair().unwrap();
        reader
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let publisher = TagPublisher::from_fd(Some(writer.into_raw_fd()));
        let mut lines = BufReader::new(reader).lines();
        publisher.set_entry(
            2,
            3,
            42,
            Some("org.example.App"),
            Some("Example"),
            Some([0, 0, 100, 100]),
            Some("ssd-frame:ssd"),
        );
        publisher.flush();
        let first = lines.next().unwrap().unwrap();
        assert!(first.contains("\"full\":true"));
        assert!(first.contains("\"pid\":42"));
        publisher.remove(2, 3);
        publisher.flush();
        let second = lines.next().unwrap().unwrap();
        assert!(second.contains("\"removed\":[[2,3]]"));
        drop(publisher);
        assert!(lines.next().is_none());
    }

    #[test]
    fn writer_marks_publisher_broken_when_socket_closes() {
        assert!(!TagPublisher::disabled().is_broken());
        let (reader, writer) = UnixStream::pair().unwrap();
        let publisher = TagPublisher::from_fd(Some(writer.into_raw_fd()));
        assert!(!publisher.is_broken());
        drop(reader);
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while !publisher.is_broken() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(publisher.is_broken());
    }

    #[test]
    fn incremental_publisher_updates_only_dirty_entries() {
        let (reader, writer) = UnixStream::pair().unwrap();
        reader
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let publisher = TagPublisher::from_fd(Some(writer.into_raw_fd()));
        let guard = publisher.client_guard(1);
        let mut lines = BufReader::new(reader).lines();

        publisher.set_entry(
            1,
            1,
            10,
            Some("App"),
            Some("One"),
            Some([0, 0, 100, 100]),
            Some("ssd-frame:ssd"),
        );
        publisher.flush();
        let first = lines.next().unwrap().unwrap();
        assert!(first.contains("\"full\":true"));
        assert!(first.contains("\"win\":1"));
        assert!(!first.contains("\"win\":2"));

        publisher.set_entry(
            1,
            2,
            11,
            Some("App"),
            Some("Two"),
            Some([10, 10, 120, 120]),
            Some("ssd-frame:ssd"),
        );
        publisher.flush();
        let second = lines.next().unwrap().unwrap();
        assert!(second.contains("\"full\":false"));
        assert!(second.contains("\"win\":2"));
        assert!(!second.contains("\"win\":1"));

        publisher.set_entry(
            1,
            1,
            10,
            Some("App"),
            Some("One renamed"),
            Some([0, 0, 100, 100]),
            Some("ssd-frame:ssd"),
        );
        publisher.flush();
        let third = lines.next().unwrap().unwrap();
        assert!(third.contains("\"title\":\"One renamed\""));
        assert!(!third.contains("\"win\":2"));

        publisher.remove(1, 1);
        publisher.flush();
        let fourth = lines.next().unwrap().unwrap();
        assert!(fourth.contains("\"entries\":[]"));
        assert!(fourth.contains("\"removed\":[[1,1]]"));

        drop(guard);
        publisher.flush();
        let fifth = lines.next().unwrap().unwrap();
        assert!(fifth.contains("\"removed\":[[1,2]]"));
        drop(publisher);
        assert!(lines.next().is_none());
    }

    #[test]
    fn xid_entries_are_published_with_zero_pid_and_null_metadata() {
        let (reader, writer) = UnixStream::pair().unwrap();
        reader
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let publisher = TagPublisher::from_fd(Some(writer.into_raw_fd()));
        let win = 0x20_0001u64;
        publisher.set_xid_entry(1, win, Some("ssd-frame:ssd"));
        publisher.flush();
        let mut lines = BufReader::new(reader).lines();
        let first = lines.next().unwrap().unwrap();
        assert!(first.contains("\"client\":1,\"win\":2097153,\"pid\":0"));
        assert!(first.contains("\"app_id\":null,\"title\":null,\"geometry\":null"));
        assert!(first.contains("\"tag\":\"ssd-frame:ssd\""));
        drop(publisher);
        assert!(lines.next().is_none());
    }

    #[test]
    fn wayland_set_entry_still_rejects_zero_pid() {
        let (reader, writer) = UnixStream::pair().unwrap();
        let publisher = TagPublisher::from_fd(Some(writer.into_raw_fd()));
        publisher.set_entry(
            1,
            0x200001,
            0,
            Some("org.example.App"),
            Some("Title"),
            Some([0, 0, 100, 100]),
            Some("ssd-frame:ssd"),
        );
        {
            let inner = publisher.inner.lock().unwrap();
            assert!(inner.entries.is_empty());
            assert!(inner.dirty.is_empty());
        }
        drop(reader);
        drop(publisher);
    }

    #[test]
    fn disabled_publisher_has_no_wake_fd_or_writer() {
        let publisher = TagPublisher::from_fd(None);
        assert!(!publisher.is_enabled());
        assert!(!publisher.is_broken());
        assert!(publisher.wake.is_none());
        publisher.set_entry(1, 1, 10, None, None, None, Some("ssd-frame:ssd"));
        publisher.set_xid_entry(1, 0x200001, Some("ssd-frame:ssd"));
        assert!(publisher.inner.lock().unwrap().entries.is_empty());
    }

    #[test]
    fn incremental_frame_lists_changed_entries_and_removals() {
        let mut changed = entry();
        changed.title = Some("Renamed".into());
        let document = serialize_frame(9, false, &[changed], &[(4, 9), (5, 1)]);
        assert!(
            document.starts_with("{\"version\":1,\"proxy_pid\":9,\"full\":false,\"entries\":[")
        );
        assert!(document.contains("\"title\":\"Renamed\""));
        assert!(document.contains("],\"removed\":[[4,9],[5,1]]}\n"));
    }
}
