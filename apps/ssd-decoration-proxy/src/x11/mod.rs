//! X11 takeover helper for GNOME Shell 49-51 / Mutter 49+.
//!
//! Mutter reads `_NET_WM_WINDOW_TAG` as an XA_STRING property and exposes it
//! through `Meta.Window.get_tag()`, while `_MOTIF_WM_HINTS` (type
//! `_MOTIF_WM_HINTS`, format 32, five CARDINAL words) controls whether Mutter
//! creates its own server-side frame. This helper forces both properties on
//! eligible managed clients, saves the client's original motif state in a
//! private backup property for crash recovery, and restores everything on
//! release or shutdown.

mod logic;

use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    os::fd::AsRawFd,
    sync::atomic::{AtomicBool, Ordering},
};

use x11rb::{
    connection::Connection,
    cookie::Cookie,
    errors::ReplyError,
    protocol::{
        Event,
        res::{ClientIdMask, ClientIdSpec, ClientIdValue, ConnectionExt as ResConnectionExt},
        xproto::{
            Atom, AtomEnum, ChangeWindowAttributesAux, ConfigureNotifyEvent,
            ConnectionExt as XprotoConnectionExt, EventMask, GetPropertyReply, PropMode, Window,
        },
    },
    rust_connection::RustConnection,
    wrapper::ConnectionExt as WrapperConnectionExt,
};

use self::logic::{
    ManageState, MotifHints, NetWmWindowType, Op, OriginalMotif, Transition, WindowSnapshot,
};
use crate::{debugln, tags::TagPublisher};

const PROPERTY_LONG_LENGTH: u32 = 4096;
const TAG_CLIENT_ID: u64 = 1;

static SHUTDOWN: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_shutdown_signal(_signal: uapi::c::c_int) {
    SHUTDOWN.store(true, Ordering::Relaxed);
}

fn install_signal_handlers() -> Result<(), String> {
    for signal in [uapi::c::SIGTERM, uapi::c::SIGINT] {
        let mut action: uapi::c::sigaction = unsafe { std::mem::zeroed() };
        action.sa_sigaction = handle_shutdown_signal as *const () as usize;
        action.sa_flags = 0;
        unsafe {
            uapi::c::sigemptyset(&mut action.sa_mask);
            if uapi::c::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
                return Err(format!(
                    "could not install signal handler: {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
    }
    Ok(())
}

struct Atoms {
    motif: Atom,
    tag: Atom,
    backup: Atom,
    client_list: Atom,
    client_list_stacking: Atom,
    wm_type: Atom,
    wm_state: Atom,
    wm_state_modal: Atom,
    wm_state_skip_taskbar: Atom,
    wm_class: Atom,
    wm_name: Atom,
    net_wm_name: Atom,
    utf8_string: Atom,
    type_normal: Atom,
    type_dialog: Atom,
    ineligible_types: Vec<Atom>,
}

impl Atoms {
    fn load(conn: &RustConnection) -> Result<Self, String> {
        fn intern(conn: &RustConnection, name: &str) -> Result<Atom, String> {
            conn.intern_atom(false, name.as_bytes())
                .map_err(|error| format!("X11 intern_atom {name}: {error}"))?
                .reply()
                .map_err(|error| format!("X11 intern_atom {name}: {error}"))
                .map(|reply| reply.atom)
        }

        let mut ineligible_types = Vec::with_capacity(12);
        for name in [
            "_NET_WM_WINDOW_TYPE_DESKTOP",
            "_NET_WM_WINDOW_TYPE_DOCK",
            "_NET_WM_WINDOW_TYPE_TOOLBAR",
            "_NET_WM_WINDOW_TYPE_MENU",
            "_NET_WM_WINDOW_TYPE_UTILITY",
            "_NET_WM_WINDOW_TYPE_SPLASH",
            "_NET_WM_WINDOW_TYPE_DROPDOWN_MENU",
            "_NET_WM_WINDOW_TYPE_POPUP_MENU",
            "_NET_WM_WINDOW_TYPE_TOOLTIP",
            "_NET_WM_WINDOW_TYPE_NOTIFICATION",
            "_NET_WM_WINDOW_TYPE_COMBO",
            "_NET_WM_WINDOW_TYPE_DND",
        ] {
            ineligible_types.push(intern(conn, name)?);
        }

        Ok(Self {
            motif: intern(conn, logic::MOTIF_PROPERTY)?,
            tag: intern(conn, logic::TAG_PROPERTY)?,
            backup: intern(conn, logic::ORIG_MOTIF_PROPERTY)?,
            client_list: intern(conn, "_NET_CLIENT_LIST")?,
            client_list_stacking: intern(conn, "_NET_CLIENT_LIST_STACKING")?,
            wm_type: intern(conn, "_NET_WM_WINDOW_TYPE")?,
            wm_state: intern(conn, "_NET_WM_STATE")?,
            wm_state_modal: intern(conn, "_NET_WM_STATE_MODAL")?,
            wm_state_skip_taskbar: intern(conn, "_NET_WM_STATE_SKIP_TASKBAR")?,
            wm_class: Atom::from(AtomEnum::WM_CLASS),
            wm_name: Atom::from(AtomEnum::WM_NAME),
            net_wm_name: intern(conn, "_NET_WM_NAME")?,
            utf8_string: intern(conn, "UTF8_STRING")?,
            type_normal: intern(conn, "_NET_WM_WINDOW_TYPE_NORMAL")?,
            type_dialog: intern(conn, "_NET_WM_WINDOW_TYPE_DIALOG")?,
            ineligible_types,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TagMetadata {
    pid: u32,
    app_id: Option<String>,
    title: Option<String>,
    geometry: [i32; 4],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CachedSnapshot {
    snapshot: WindowSnapshot,
    geometry: [i32; 4],
}

struct X11Helper {
    conn: RustConnection,
    root: Window,
    atoms: Atoms,
    clients: BTreeSet<Window>,
    windows: BTreeMap<Window, ManageState>,
    snapshots: BTreeMap<Window, CachedSnapshot>,
    tag_meta: BTreeMap<Window, TagMetadata>,
    publisher: TagPublisher,
}

fn connect_display() -> Result<(RustConnection, usize), String> {
    if env::var_os("DISPLAY").is_none_or(|display| display.is_empty()) {
        return Err("DISPLAY is not set".into());
    }
    RustConnection::connect(None)
        .map_err(|error| format!("could not connect to X11 display: {error}"))
}

fn root_for_screen(conn: &RustConnection, screen_num: usize) -> Result<Window, String> {
    conn.setup()
        .roots
        .get(screen_num)
        .map(|screen| screen.root)
        .ok_or_else(|| format!("X11 screen {screen_num} does not exist"))
}

fn reply_or_none<T>(result: Result<T, ReplyError>, context: &str) -> Result<Option<T>, String> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(ReplyError::X11Error(error)) => {
            debugln!("[decor] x11 {context}: {error:?}");
            Ok(None)
        }
        Err(ReplyError::ConnectionError(error)) => Err(format!("X11 {context}: {error}")),
    }
}

fn parse_u32s(value: &[u8]) -> Vec<u32> {
    value
        .chunks_exact(4)
        .map(|chunk| u32::from_ne_bytes(chunk.try_into().unwrap()))
        .collect()
}

fn parse_atom_list(reply: Option<&GetPropertyReply>) -> Vec<Atom> {
    let Some(reply) = reply else {
        return Vec::new();
    };
    if reply.type_ == 0 || reply.type_ != Atom::from(AtomEnum::ATOM) || reply.format != 32 {
        return Vec::new();
    }
    parse_u32s(&reply.value)
}

fn parse_window_list(reply: Option<&GetPropertyReply>) -> Vec<Window> {
    let Some(reply) = reply else {
        return Vec::new();
    };
    if reply.type_ == 0 || reply.type_ != Atom::from(AtomEnum::WINDOW) || reply.format != 32 {
        return Vec::new();
    }
    parse_u32s(&reply.value)
}

fn parse_window_property(reply: Option<&GetPropertyReply>) -> Option<Window> {
    let reply = reply?;
    if reply.type_ == 0
        || reply.type_ != Atom::from(AtomEnum::WINDOW)
        || reply.format != 32
        || reply.value.len() < 4
    {
        return None;
    }
    Some(u32::from_ne_bytes(reply.value[..4].try_into().unwrap()))
}

fn parse_motif(reply: Option<&GetPropertyReply>, motif: Atom) -> Option<MotifHints> {
    let reply = reply?;
    if reply.type_ != motif || reply.format != 32 || reply.value.len() != 20 {
        return None;
    }
    let mut words = [0; 5];
    for (slot, chunk) in words.iter_mut().zip(reply.value.chunks_exact(4)) {
        *slot = u32::from_ne_bytes(chunk.try_into().unwrap());
    }
    MotifHints::from_words(&words)
}

fn parse_tag_is_ssd(reply: Option<&GetPropertyReply>) -> bool {
    let Some(reply) = reply else {
        return false;
    };
    reply.type_ == Atom::from(AtomEnum::STRING)
        && reply.format == 8
        && reply.value == logic::TAG_SSD.as_bytes()
}

/// The extension matches tag entries by width and height only, so a
/// position-only move must not publish a frame. The x/y pair is still kept in
/// the cached metadata for later size, title or class updates.
fn geometry_affects_tag(old: [i32; 4], new: [i32; 4]) -> bool {
    old[2] != new[2] || old[3] != new[3]
}

fn parse_wm_class(reply: Option<&GetPropertyReply>) -> Option<String> {
    let reply = reply?;
    if reply.type_ != Atom::from(AtomEnum::STRING) || reply.format != 8 {
        return None;
    }
    let mut parts = reply.value.split(|&byte| byte == 0);
    let instance = parts.next().unwrap_or(&[]);
    let class = parts.next().unwrap_or(&[]);
    let selected = if class.is_empty() { instance } else { class };
    if selected.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(selected).into_owned())
}

fn parse_net_wm_name(reply: Option<&GetPropertyReply>, utf8_string: Atom) -> Option<String> {
    let reply = reply?;
    if reply.type_ != utf8_string || reply.format != 8 {
        return None;
    }
    String::from_utf8(reply.value.clone()).ok()
}

fn parse_wm_name(reply: Option<&GetPropertyReply>, utf8_string: Atom) -> Option<String> {
    let reply = reply?;
    if reply.format != 8 {
        return None;
    }
    if reply.type_ == utf8_string {
        String::from_utf8(reply.value.clone()).ok()
    } else if reply.type_ == Atom::from(AtomEnum::STRING) {
        Some(reply.value.iter().map(|&byte| byte as char).collect())
    } else {
        None
    }
}

fn parse_client_pid(ids: &[ClientIdValue]) -> Option<u32> {
    let local_pid = u32::from(ClientIdMask::LOCAL_CLIENT_PID);
    ids.iter().find_map(|id| {
        let mask = u32::from(id.spec.mask);
        if mask & local_pid == 0 {
            return None;
        }
        let index = (mask & (local_pid - 1)).count_ones() as usize;
        id.value.get(index).copied().filter(|&pid| pid != 0)
    })
}

fn query_client_pid(conn: &RustConnection, window: Window) -> Option<u32> {
    let spec = [ClientIdSpec {
        client: window,
        mask: ClientIdMask::LOCAL_CLIENT_PID,
    }];
    let cookie = match conn.res_query_client_ids(&spec) {
        Ok(cookie) => cookie,
        Err(error) => {
            debugln!("[decor] x11 QueryClientIds 0x{window:x}: {error}");
            return None;
        }
    };
    let reply = match cookie.reply() {
        Ok(reply) => reply,
        Err(ReplyError::X11Error(error)) => {
            debugln!("[decor] x11 QueryClientIds 0x{window:x}: {error:?}");
            return None;
        }
        Err(ReplyError::ConnectionError(error)) => {
            debugln!("[decor] x11 QueryClientIds 0x{window:x}: {error}");
            return None;
        }
    };
    let pid = parse_client_pid(&reply.ids);
    if pid.is_none() {
        debugln!("[decor] x11 QueryClientIds 0x{window:x}: no local client pid");
    }
    pid
}

#[derive(Debug, PartialEq, Eq)]
enum BackupRead {
    Absent,
    Valid(OriginalMotif),
    Invalid,
}

fn parse_backup(reply: Option<&GetPropertyReply>) -> BackupRead {
    let Some(reply) = reply else {
        return BackupRead::Absent;
    };
    if reply.type_ == 0 {
        return BackupRead::Absent;
    }
    if reply.type_ != Atom::from(AtomEnum::CARDINAL)
        || reply.format != 32
        || reply.value.len() != 8 * 4
    {
        return BackupRead::Invalid;
    }
    let mut words = [0; 8];
    for (slot, chunk) in words.iter_mut().zip(reply.value.chunks_exact(4)) {
        *slot = u32::from_ne_bytes(chunk.try_into().unwrap());
    }
    match OriginalMotif::decode(&words) {
        Some(original) => BackupRead::Valid(original),
        None => BackupRead::Invalid,
    }
}

fn get_property_cookie<'a>(
    conn: &'a RustConnection,
    window: Window,
    property: Atom,
    request_type: Atom,
) -> Result<Cookie<'a, RustConnection, GetPropertyReply>, String> {
    conn.get_property(
        false,
        window,
        property,
        request_type,
        0,
        PROPERTY_LONG_LENGTH,
    )
    .map_err(|error| format!("X11 get_property 0x{window:x}: {error}"))
}

fn get_property_raw(
    conn: &RustConnection,
    window: Window,
    property: Atom,
    request_type: Atom,
) -> Result<Option<GetPropertyReply>, String> {
    let cookie = get_property_cookie(conn, window, property, request_type)?;
    reply_or_none(cookie.reply(), &format!("get_property 0x{window:x}"))
}

fn read_client_list_raw(
    conn: &RustConnection,
    root: Window,
    atoms: &Atoms,
) -> Result<BTreeSet<Window>, String> {
    let list_reply = get_property_raw(conn, root, atoms.client_list, AtomEnum::WINDOW.into())?;
    let stacking_reply = get_property_raw(
        conn,
        root,
        atoms.client_list_stacking,
        AtomEnum::WINDOW.into(),
    )?;
    let mut list = BTreeSet::new();
    list.extend(parse_window_list(list_reply.as_ref()));
    list.extend(parse_window_list(stacking_reply.as_ref()));
    Ok(list)
}

fn read_root_children_raw(conn: &RustConnection, root: Window) -> Result<Vec<Window>, String> {
    let cookie = conn
        .query_tree(root)
        .map_err(|error| format!("X11 query_tree root: {error}"))?;
    let reply = reply_or_none(cookie.reply(), "query_tree root")?;
    Ok(reply.map(|reply| reply.children).unwrap_or_default())
}

fn read_motif_raw(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<Option<MotifHints>, String> {
    let reply = get_property_raw(conn, window, atoms.motif, atoms.motif)?;
    Ok(parse_motif(reply.as_ref(), atoms.motif))
}

fn apply_ops_raw(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
    ops: &[Op],
) -> Result<(), String> {
    for op in ops {
        match *op {
            Op::SetBackup(original) => {
                let words = original.encode();
                conn.change_property32(
                    PropMode::REPLACE,
                    window,
                    atoms.backup,
                    AtomEnum::CARDINAL,
                    &words,
                )
                .map_err(|error| format!("X11 set backup 0x{window:x}: {error}"))?;
            }
            Op::DeleteBackup => {
                conn.delete_property(window, atoms.backup)
                    .map_err(|error| format!("X11 delete backup 0x{window:x}: {error}"))?;
            }
            Op::SetMotif(hints) => {
                let words = hints.words();
                conn.change_property32(PropMode::REPLACE, window, atoms.motif, atoms.motif, &words)
                    .map_err(|error| format!("X11 set motif 0x{window:x}: {error}"))?;
            }
            Op::DeleteMotif => {
                conn.delete_property(window, atoms.motif)
                    .map_err(|error| format!("X11 delete motif 0x{window:x}: {error}"))?;
            }
            Op::SetTag => {
                conn.change_property8(
                    PropMode::REPLACE,
                    window,
                    atoms.tag,
                    AtomEnum::STRING,
                    logic::TAG_SSD.as_bytes(),
                )
                .map_err(|error| format!("X11 set tag 0x{window:x}: {error}"))?;
            }
            Op::DeleteTag => {
                conn.delete_property(window, atoms.tag)
                    .map_err(|error| format!("X11 delete tag 0x{window:x}: {error}"))?;
            }
        }
    }
    Ok(())
}

impl X11Helper {
    fn new(conn: RustConnection, screen_num: usize) -> Result<Self, String> {
        let root = root_for_screen(&conn, screen_num)?;
        let atoms = Atoms::load(&conn)?;
        let attributes = ChangeWindowAttributesAux::new()
            .event_mask(EventMask::SUBSTRUCTURE_NOTIFY | EventMask::PROPERTY_CHANGE);
        conn.change_window_attributes(root, &attributes)
            .map_err(|error| format!("X11 select root events: {error}"))?;
        let mut helper = Self {
            conn,
            root,
            atoms,
            clients: BTreeSet::new(),
            windows: BTreeMap::new(),
            snapshots: BTreeMap::new(),
            tag_meta: BTreeMap::new(),
            publisher: TagPublisher::new(),
        };
        helper.sync_client_list()?;
        connector_flush(&helper.conn)?;
        Ok(helper)
    }

    fn get_property(
        &self,
        window: Window,
        property: Atom,
        request_type: Atom,
    ) -> Result<Option<GetPropertyReply>, String> {
        get_property_raw(&self.conn, window, property, request_type)
    }

    fn read_motif(&self, window: Window) -> Result<Option<MotifHints>, String> {
        read_motif_raw(&self.conn, &self.atoms, window)
    }

    fn read_wm_class(&self, window: Window) -> Result<Option<String>, String> {
        let reply = self.get_property(window, self.atoms.wm_class, AtomEnum::STRING.into())?;
        Ok(parse_wm_class(reply.as_ref()))
    }

    fn read_title(&self, window: Window) -> Result<Option<String>, String> {
        let net_reply =
            self.get_property(window, self.atoms.net_wm_name, self.atoms.utf8_string)?;
        if let Some(title) = parse_net_wm_name(net_reply.as_ref(), self.atoms.utf8_string) {
            return Ok(Some(title));
        }
        let wm_reply = self.get_property(window, self.atoms.wm_name, AtomEnum::ANY.into())?;
        Ok(parse_wm_name(wm_reply.as_ref(), self.atoms.utf8_string))
    }

    fn ensure_tag_metadata(
        &mut self,
        window: Window,
        geometry: [i32; 4],
    ) -> Result<Option<u32>, String> {
        if let Some(metadata) = self.tag_meta.get_mut(&window) {
            metadata.geometry = geometry;
            return Ok(Some(metadata.pid));
        }
        let Some(pid) = query_client_pid(&self.conn, window) else {
            return Ok(None);
        };
        let app_id = self.read_wm_class(window)?;
        let title = self.read_title(window)?;
        self.tag_meta.insert(
            window,
            TagMetadata {
                pid,
                app_id,
                title,
                geometry,
            },
        );
        Ok(Some(pid))
    }

    fn refresh_tag_metadata(&mut self, window: Window, atom: Atom) -> Result<(), String> {
        if !self.publisher.is_enabled() {
            return Ok(());
        }
        if !matches!(self.windows.get(&window), Some(ManageState::TakenOver(_))) {
            return Ok(());
        }
        if !self.tag_meta.contains_key(&window) {
            debugln!("[decor] x11 tag metadata missing window=0x{window:x}");
            return Ok(());
        }
        let changed = if atom == self.atoms.wm_class {
            let app_id = self.read_wm_class(window)?;
            self.tag_meta.get_mut(&window).is_some_and(|metadata| {
                if metadata.app_id == app_id {
                    false
                } else {
                    metadata.app_id = app_id;
                    true
                }
            })
        } else if atom == self.atoms.net_wm_name || atom == self.atoms.wm_name {
            let title = self.read_title(window)?;
            self.tag_meta.get_mut(&window).is_some_and(|metadata| {
                if metadata.title == title {
                    false
                } else {
                    metadata.title = title;
                    true
                }
            })
        } else {
            false
        };
        if changed {
            self.publish_tag_entry(window);
        }
        Ok(())
    }

    fn publish_tag_entry(&self, window: Window) {
        if !self.publisher.is_enabled() {
            return;
        }
        if !matches!(self.windows.get(&window), Some(ManageState::TakenOver(_))) {
            self.publisher.remove(TAG_CLIENT_ID, u64::from(window));
            return;
        }
        let Some(metadata) = self.tag_meta.get(&window) else {
            self.publisher.remove(TAG_CLIENT_ID, u64::from(window));
            return;
        };
        self.publisher.set_entry(
            TAG_CLIENT_ID,
            u64::from(window),
            metadata.pid,
            metadata.app_id.as_deref(),
            metadata.title.as_deref(),
            Some(metadata.geometry),
            Some(logic::TAG_SSD),
        );
    }

    fn clear_tag_state(&mut self, window: Window) {
        self.tag_meta.remove(&window);
        self.publisher.remove(TAG_CLIENT_ID, u64::from(window));
    }

    fn clear_window_state(&mut self, window: Window) {
        self.clear_tag_state(window);
        self.snapshots.remove(&window);
    }

    fn read_transient(&self, window: Window) -> Result<Option<Window>, String> {
        let reply = self.get_property(
            window,
            AtomEnum::WM_TRANSIENT_FOR.into(),
            AtomEnum::WINDOW.into(),
        )?;
        Ok(parse_window_property(reply.as_ref()))
    }

    fn classify_window_type(&self, atom: Atom) -> Option<NetWmWindowType> {
        if atom == self.atoms.type_normal {
            Some(NetWmWindowType::Normal)
        } else if atom == self.atoms.type_dialog {
            Some(NetWmWindowType::Dialog)
        } else if self.atoms.ineligible_types.contains(&atom) {
            Some(NetWmWindowType::Ineligible)
        } else {
            None
        }
    }

    fn transient_target_valid(&self, window: Window, target: Window) -> Result<bool, String> {
        if !self.clients.contains(&target) {
            return Ok(false);
        }
        logic::transient_chain_valid(window, target, self.root, |current| {
            self.read_transient(current)
        })
    }

    fn snapshot(&self, window: Window) -> Result<Option<(WindowSnapshot, [i32; 4])>, String> {
        let geometry_cookie = self
            .conn
            .get_geometry(window)
            .map_err(|error| format!("X11 get_geometry 0x{window:x}: {error}"))?;
        let type_cookie = get_property_cookie(
            &self.conn,
            window,
            self.atoms.wm_type,
            AtomEnum::ATOM.into(),
        )?;
        let state_cookie = get_property_cookie(
            &self.conn,
            window,
            self.atoms.wm_state,
            AtomEnum::ATOM.into(),
        )?;
        let transient_cookie = get_property_cookie(
            &self.conn,
            window,
            AtomEnum::WM_TRANSIENT_FOR.into(),
            AtomEnum::WINDOW.into(),
        )?;
        let motif_cookie =
            get_property_cookie(&self.conn, window, self.atoms.motif, self.atoms.motif)?;
        let tag_cookie =
            get_property_cookie(&self.conn, window, self.atoms.tag, AtomEnum::STRING.into())?;

        let Some(geometry) = reply_or_none(
            geometry_cookie.reply(),
            &format!("get_geometry 0x{window:x}"),
        )?
        else {
            return Ok(None);
        };
        let type_reply = reply_or_none(type_cookie.reply(), &format!("get_property 0x{window:x}"))?;
        let state_reply =
            reply_or_none(state_cookie.reply(), &format!("get_property 0x{window:x}"))?;
        let transient_reply = reply_or_none(
            transient_cookie.reply(),
            &format!("get_property 0x{window:x}"),
        )?;
        let motif_reply =
            reply_or_none(motif_cookie.reply(), &format!("get_property 0x{window:x}"))?;
        let tag_reply = reply_or_none(tag_cookie.reply(), &format!("get_property 0x{window:x}"))?;

        let state_atoms = parse_atom_list(state_reply.as_ref());
        let modal = state_atoms.contains(&self.atoms.wm_state_modal);
        let state_skip_taskbar = state_atoms.contains(&self.atoms.wm_state_skip_taskbar);

        let transient = parse_window_property(transient_reply.as_ref());
        let has_transient_for = match transient {
            Some(target) => self.transient_target_valid(window, target)?,
            None => false,
        };

        let raw_types = parse_atom_list(type_reply.as_ref());
        let mut recognized = Vec::with_capacity(raw_types.len());
        for atom in raw_types {
            if let Some(kind) = self.classify_window_type(atom) {
                recognized.push(kind);
            }
        }
        let window_type = logic::resolve_window_type(&recognized, has_transient_for, modal);
        let geometry_rect = [
            i32::from(geometry.x),
            i32::from(geometry.y),
            i32::from(geometry.width),
            i32::from(geometry.height),
        ];

        Ok(Some((
            WindowSnapshot {
                window_type,
                has_transient_for,
                state_skip_taskbar,
                motif: parse_motif(motif_reply.as_ref(), self.atoms.motif),
                tag_is_ssd: parse_tag_is_ssd(tag_reply.as_ref()),
                width: geometry.width.into(),
                height: geometry.height.into(),
            },
            geometry_rect,
        )))
    }

    fn apply_ops(&self, window: Window, ops: &[Op]) -> Result<(), String> {
        apply_ops_raw(&self.conn, &self.atoms, window, ops)
    }

    fn sync_client_list(&mut self) -> Result<(), String> {
        let list = read_client_list_raw(&self.conn, self.root, &self.atoms)?;
        self.clients = list.clone();

        let removed: Vec<Window> = self
            .windows
            .keys()
            .copied()
            .filter(|window| !list.contains(window))
            .collect();
        for window in removed {
            self.unmanage_window(window)?;
        }
        for window in list {
            if !self.windows.contains_key(&window) {
                self.add_window(window)?;
            }
        }
        Ok(())
    }

    fn unmanage_window(&mut self, window: Window) -> Result<(), String> {
        let Some(state) = self.windows.remove(&window) else {
            return Ok(());
        };
        self.clear_window_state(window);
        if let ManageState::TakenOver(original) = state {
            let current = self.read_motif(window)?;
            self.apply_ops(window, &logic::restore_ops(original, current))?;
            debugln!("[decor] x11 release unmanaged window=0x{window:x}");
            connector_flush(&self.conn)?;
        }
        Ok(())
    }

    fn add_window(&mut self, window: Window) -> Result<(), String> {
        let attributes_cookie = self
            .conn
            .get_window_attributes(window)
            .map_err(|error| format!("X11 get_window_attributes 0x{window:x}: {error}"))?;
        let Some(attributes) = reply_or_none(
            attributes_cookie.reply(),
            &format!("get_window_attributes 0x{window:x}"),
        )?
        else {
            return Ok(());
        };
        if attributes.override_redirect {
            return Ok(());
        }

        let mask = EventMask::PROPERTY_CHANGE | EventMask::STRUCTURE_NOTIFY;
        let aux = ChangeWindowAttributesAux::new().event_mask(mask);
        self.conn
            .change_window_attributes(window, &aux)
            .map_err(|error| format!("X11 select client events 0x{window:x}: {error}"))?;

        let backup_reply = self.get_property(window, self.atoms.backup, AtomEnum::ANY.into())?;
        let (state, cleanup) = match parse_backup(backup_reply.as_ref()) {
            BackupRead::Absent => (ManageState::Unmanaged, false),
            BackupRead::Valid(original) => (ManageState::TakenOver(original), false),
            BackupRead::Invalid => {
                debugln!("[decor] x11 invalid backup on window=0x{window:x}");
                (ManageState::Unmanaged, true)
            }
        };
        if cleanup {
            let current = self.read_motif(window)?;
            self.apply_ops(window, &logic::invalid_backup_cleanup_ops(current))?;
            connector_flush(&self.conn)?;
        }

        self.windows.insert(window, state);
        self.reconcile(window)
    }

    fn reconcile(&mut self, window: Window) -> Result<(), String> {
        let Some(&state) = self.windows.get(&window) else {
            return Ok(());
        };
        let Some((snapshot, geometry)) = self.snapshot(window)? else {
            self.windows.remove(&window);
            self.clear_window_state(window);
            return Ok(());
        };
        self.snapshots
            .insert(window, CachedSnapshot { snapshot, geometry });
        self.apply_snapshot(window, state, snapshot, geometry)
    }

    fn apply_snapshot(
        &mut self,
        window: Window,
        state: ManageState,
        snapshot: WindowSnapshot,
        geometry: [i32; 4],
    ) -> Result<(), String> {
        let transition = logic::decide(snapshot, state);
        let channel_enabled = self.publisher.is_enabled();
        if channel_enabled
            && (matches!(state, ManageState::TakenOver(_))
                || matches!(transition, Transition::Acquire(_)))
        {
            let pid = self.ensure_tag_metadata(window, geometry)?;
            if !logic::pid_satisfies_channel(channel_enabled, pid) {
                match state {
                    ManageState::TakenOver(original) => {
                        self.apply_ops(window, &logic::restore_ops(original, snapshot.motif))?;
                        self.windows.insert(window, ManageState::Unmanaged);
                        self.clear_tag_state(window);
                        debugln!("[decor] x11 release window=0x{window:x} (no client pid)");
                    }
                    ManageState::Unmanaged => {
                        self.clear_tag_state(window);
                        debugln!("[decor] x11 skip window=0x{window:x} (no client pid)");
                    }
                }
                connector_flush(&self.conn)?;
                return Ok(());
            }
        }
        match transition {
            Transition::Ignore | Transition::Keep => {}
            Transition::Acquire(original) => {
                self.apply_ops(window, &logic::acquire_ops(original))?;
                self.windows
                    .insert(window, ManageState::TakenOver(original));
                debugln!("[decor] x11 acquire window=0x{window:x}");
            }
            Transition::Update(new_original) => {
                let ManageState::TakenOver(old_original) = state else {
                    return Ok(());
                };
                let ops = logic::update_ops(
                    old_original,
                    new_original,
                    snapshot.motif,
                    snapshot.tag_is_ssd,
                );
                self.apply_ops(window, &ops)?;
                self.windows
                    .insert(window, ManageState::TakenOver(new_original));
                if old_original != new_original {
                    debugln!("[decor] x11 update window=0x{window:x}");
                }
            }
            Transition::Release(original) => {
                self.apply_ops(window, &logic::release_ops(original))?;
                self.windows.insert(window, ManageState::Unmanaged);
                self.clear_tag_state(window);
                debugln!("[decor] x11 release window=0x{window:x}");
            }
        }
        if matches!(self.windows.get(&window), Some(ManageState::TakenOver(_))) {
            self.publish_tag_entry(window);
        } else {
            self.publisher.remove(TAG_CLIENT_ID, u64::from(window));
        }
        connector_flush(&self.conn)?;
        Ok(())
    }

    fn handle_configure_notify(&mut self, event: ConfigureNotifyEvent) -> Result<(), String> {
        let window = event.window;
        let Some(&state) = self.windows.get(&window) else {
            return Ok(());
        };
        let geometry = [
            i32::from(event.x),
            i32::from(event.y),
            i32::from(event.width),
            i32::from(event.height),
        ];
        let Some(cached) = self.snapshots.get_mut(&window) else {
            return self.reconcile(window);
        };
        let old_geometry = cached.geometry;
        let new_width = u32::from(event.width);
        let new_height = u32::from(event.height);
        let size_changed =
            cached.snapshot.width != new_width || cached.snapshot.height != new_height;
        cached.snapshot.width = new_width;
        cached.snapshot.height = new_height;
        cached.geometry = geometry;
        let snapshot = cached.snapshot;
        match state {
            ManageState::TakenOver(_) => {
                if let Some(metadata) = self.tag_meta.get_mut(&window) {
                    metadata.geometry = geometry;
                }
                if self.publisher.is_enabled() && geometry_affects_tag(old_geometry, geometry) {
                    self.publish_tag_entry(window);
                }
                Ok(())
            }
            ManageState::Unmanaged => {
                if !size_changed {
                    return Ok(());
                }
                self.apply_snapshot(window, state, snapshot, geometry)
            }
        }
    }

    fn forget_window(&mut self, window: Window) {
        self.windows.remove(&window);
        self.clients.remove(&window);
        self.clear_window_state(window);
    }

    fn handle_event(&mut self, event: Event) -> Result<(), String> {
        match event {
            Event::PropertyNotify(event) => {
                if event.window == self.root {
                    if event.atom == self.atoms.client_list
                        || event.atom == self.atoms.client_list_stacking
                    {
                        self.sync_client_list()?;
                    }
                } else if event.atom == self.atoms.wm_class
                    || event.atom == self.atoms.wm_name
                    || event.atom == self.atoms.net_wm_name
                {
                    if self.publisher.is_enabled() {
                        self.refresh_tag_metadata(event.window, event.atom)?;
                    }
                } else if event.atom == self.atoms.motif
                    || event.atom == self.atoms.tag
                    || event.atom == self.atoms.wm_type
                    || event.atom == self.atoms.wm_state
                    || event.atom == Atom::from(AtomEnum::WM_TRANSIENT_FOR)
                {
                    self.reconcile(event.window)?;
                }
            }
            Event::ConfigureNotify(event) => {
                self.handle_configure_notify(event)?;
            }
            Event::MapNotify(event) => {
                if event.event == self.root {
                    self.sync_client_list()?;
                }
                if self.windows.contains_key(&event.window) {
                    self.reconcile(event.window)?;
                }
            }
            Event::UnmapNotify(event) => {
                if event.event == self.root {
                    self.sync_client_list()?;
                }
                if self.windows.contains_key(&event.window) {
                    self.reconcile(event.window)?;
                }
            }
            Event::ReparentNotify(event) => {
                if event.event == self.root {
                    self.sync_client_list()?;
                }
                if self.windows.contains_key(&event.window) {
                    self.reconcile(event.window)?;
                }
            }
            Event::DestroyNotify(event) => {
                if self.windows.contains_key(&event.window) {
                    self.forget_window(event.window);
                }
                if event.event == self.root {
                    self.sync_client_list()?;
                }
            }
            Event::Error(error) => {
                debugln!("[decor] x11 error: {error:?}");
            }
            _ => {}
        }
        Ok(())
    }

    fn shutdown(&mut self) {
        let windows: Vec<(Window, ManageState)> = self
            .windows
            .iter()
            .map(|(&window, &state)| (window, state))
            .collect();
        for (window, state) in windows {
            self.clear_window_state(window);
            if let ManageState::TakenOver(original) = state {
                let ops = match self.read_motif(window) {
                    Ok(current) => logic::restore_ops(original, current),
                    Err(error) => {
                        debugln!("[decor] x11 shutdown read motif 0x{window:x}: {error}");
                        logic::release_ops(original)
                    }
                };
                if let Err(error) = self.apply_ops(window, &ops) {
                    debugln!("[decor] x11 shutdown release 0x{window:x}: {error}");
                } else {
                    debugln!("[decor] x11 shutdown release window=0x{window:x}");
                }
            }
        }
        self.publisher.flush();
        if let Err(error) = self.conn.flush() {
            debugln!("[decor] x11 shutdown flush: {error}");
        }
        let _ = WrapperConnectionExt::sync(&self.conn);
    }
}

fn connector_flush(conn: &RustConnection) -> Result<(), String> {
    conn.flush().map_err(|error| format!("X11 flush: {error}"))
}

fn restore_window(conn: &RustConnection, atoms: &Atoms, window: Window) -> Result<(), String> {
    let backup_reply = get_property_raw(conn, window, atoms.backup, AtomEnum::ANY.into())?;
    match parse_backup(backup_reply.as_ref()) {
        BackupRead::Absent => Ok(()),
        BackupRead::Valid(original) => {
            let current = read_motif_raw(conn, atoms, window)?;
            debugln!("[decor] x11 restore window=0x{window:x}");
            let ops = logic::restore_ops(original, current);
            apply_ops_raw(conn, atoms, window, &ops)
        }
        BackupRead::Invalid => {
            let current = read_motif_raw(conn, atoms, window)?;
            debugln!("[decor] x11 invalid backup restore window=0x{window:x}");
            let ops = logic::invalid_backup_cleanup_ops(current);
            apply_ops_raw(conn, atoms, window, &ops)
        }
    }
}

pub(crate) fn restore() -> Result<(), String> {
    let (conn, screen_num) = connect_display()?;
    let root = root_for_screen(&conn, screen_num)?;
    let atoms = Atoms::load(&conn)?;
    let mut targets = read_client_list_raw(&conn, root, &atoms)?;
    targets.extend(read_root_children_raw(&conn, root)?);
    for window in targets {
        restore_window(&conn, &atoms, window)?;
    }
    connector_flush(&conn)?;
    WrapperConnectionExt::sync(&conn).map_err(|error| format!("X11 sync: {error}"))?;
    Ok(())
}

pub(crate) fn run() -> Result<(), String> {
    install_signal_handlers()?;
    let (conn, screen_num) = connect_display()?;
    if SHUTDOWN.load(Ordering::Relaxed) {
        return Ok(());
    }
    let mut helper = X11Helper::new(conn, screen_num)?;
    let fd = helper.conn.stream().as_raw_fd();
    let mut channel_broken = false;

    while !SHUTDOWN.load(Ordering::Relaxed) {
        while !SHUTDOWN.load(Ordering::Relaxed) {
            let event = helper
                .conn
                .poll_for_event()
                .map_err(|error| format!("X11 event loop: {error}"))?;
            let Some(event) = event else {
                break;
            };
            helper.handle_event(event)?;
        }
        if SHUTDOWN.load(Ordering::Relaxed) {
            break;
        }
        if helper.publisher.is_broken() {
            channel_broken = true;
            break;
        }
        connector_flush(&helper.conn)?;

        let mut pollfd = uapi::c::pollfd {
            fd,
            events: uapi::c::POLLIN,
            revents: 0,
        };
        match uapi::poll(std::slice::from_mut(&mut pollfd), 100) {
            Ok(_) => {}
            Err(error) if error == uapi::Errno(uapi::c::EINTR) => continue,
            Err(error) => return Err(format!("poll X11 connection: {error}")),
        }
        if pollfd.revents & (uapi::c::POLLERR | uapi::c::POLLHUP | uapi::c::POLLNVAL) != 0 {
            if let Some(event) = helper
                .conn
                .poll_for_event()
                .map_err(|error| format!("X11 event loop: {error}"))?
            {
                helper.handle_event(event)?;
            } else {
                return Err("X11 connection closed".into());
            }
        }
    }

    helper.shutdown();
    if channel_broken || helper.publisher.is_broken() {
        return Err("X11 tag channel closed".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn property_reply(type_: Atom, format: u8, value: Vec<u8>) -> GetPropertyReply {
        let value_len = match format {
            32 => value.len() as u32 / 4,
            _ => value.len() as u32,
        };
        GetPropertyReply {
            format,
            sequence: 0,
            length: 0,
            type_,
            bytes_after: 0,
            value_len,
            value,
        }
    }

    fn words_bytes(words: &[u32]) -> Vec<u8> {
        words.iter().flat_map(|word| word.to_ne_bytes()).collect()
    }

    #[test]
    fn parses_only_expected_property_types() {
        let reply = |type_| property_reply(type_, 8, logic::TAG_SSD.as_bytes().to_vec());
        assert!(parse_tag_is_ssd(Some(&reply(AtomEnum::STRING.into()))));
        assert!(!parse_tag_is_ssd(Some(&reply(AtomEnum::ATOM.into()))));
        assert!(!parse_tag_is_ssd(Some(&reply(0))));
    }

    #[test]
    fn motif_parse_requires_standard_type_format_and_five_words() {
        let motif = Atom::from(123u32);
        let wrong_type = Atom::from(124u32);
        let words = [1, 2, 3, 4, 5];
        let valid = words_bytes(&words);

        assert_eq!(parse_motif(None, motif), None);
        assert_eq!(
            parse_motif(Some(&property_reply(wrong_type, 32, valid.clone())), motif),
            None
        );
        assert_eq!(
            parse_motif(Some(&property_reply(motif, 8, vec![0; 20])), motif),
            None
        );
        for len in [0usize, 4, 8, 12, 16, 24] {
            let reply = property_reply(motif, 32, vec![0; len]);
            assert_eq!(parse_motif(Some(&reply), motif), None, "len={len}");
        }
        let reply = property_reply(motif, 32, valid);
        assert_eq!(
            parse_motif(Some(&reply), motif),
            MotifHints::from_words(&words)
        );
    }

    #[test]
    fn backup_parse_distinguishes_absent_invalid_and_valid() {
        let cardinal = Atom::from(AtomEnum::CARDINAL);
        let original = OriginalMotif {
            hints: MotifHints::from_words(&[1, 2, 3, 4, 5]),
        };

        assert_eq!(parse_backup(None), BackupRead::Absent);
        assert_eq!(
            parse_backup(Some(&property_reply(0, 0, Vec::new()))),
            BackupRead::Absent
        );
        assert_eq!(
            parse_backup(Some(&property_reply(
                AtomEnum::STRING.into(),
                8,
                vec![0; 32],
            ))),
            BackupRead::Invalid
        );
        assert_eq!(
            parse_backup(Some(&property_reply(cardinal, 32, vec![0; 28]))),
            BackupRead::Invalid
        );
        assert_eq!(
            parse_backup(Some(&property_reply(
                cardinal,
                32,
                words_bytes(&original.encode()),
            ))),
            BackupRead::Valid(original)
        );
    }

    #[test]
    fn wm_class_prefers_class_and_falls_back_to_instance() {
        let string = Atom::from(AtomEnum::STRING);
        let reply = |value: &[u8]| property_reply(string, 8, value.to_vec());
        assert_eq!(
            parse_wm_class(Some(&reply(b"x11-probe\0X11Probe\0"))),
            Some("X11Probe".into())
        );
        assert_eq!(
            parse_wm_class(Some(&reply(b"\0X11Probe\0"))),
            Some("X11Probe".into())
        );
        assert_eq!(
            parse_wm_class(Some(&reply(b"x11-probe\0\0"))),
            Some("x11-probe".into())
        );
        assert_eq!(
            parse_wm_class(Some(&reply(b"x11-probe"))),
            Some("x11-probe".into())
        );
        assert_eq!(parse_wm_class(Some(&reply(b"\0\0"))), None);
        assert_eq!(
            parse_wm_class(Some(&property_reply(
                Atom::from(AtomEnum::ATOM),
                8,
                b"x\0y\0".to_vec()
            ))),
            None
        );
    }

    #[test]
    fn title_prefers_utf8_net_wm_name_then_wm_name() {
        let utf8_string = Atom::from(100u32);
        let string = Atom::from(AtomEnum::STRING);
        let latin1 = property_reply(string, 8, vec![b'c', 0xe9]);
        assert_eq!(parse_net_wm_name(Some(&latin1), utf8_string), None);
        assert_eq!(parse_wm_name(Some(&latin1), utf8_string), Some("cé".into()));

        let utf8 = property_reply(utf8_string, 8, "héllo".as_bytes().to_vec());
        assert_eq!(
            parse_net_wm_name(Some(&utf8), utf8_string),
            Some("héllo".into())
        );
        assert_eq!(
            parse_wm_name(Some(&utf8), utf8_string),
            Some("héllo".into())
        );
        assert_eq!(
            parse_net_wm_name(
                Some(&property_reply(utf8_string, 8, vec![0xff])),
                utf8_string
            ),
            None
        );
    }

    #[test]
    fn geometry_affects_tag_only_on_size_changes() {
        let base = [10, 20, 320, 200];
        assert!(!geometry_affects_tag(base, base));
        assert!(!geometry_affects_tag(base, [50, 80, 320, 200]));
        assert!(geometry_affects_tag(base, [10, 20, 321, 200]));
        assert!(geometry_affects_tag(base, [10, 20, 320, 201]));
        assert!(geometry_affects_tag(base, [50, 80, 400, 250]));
    }

    #[test]
    fn client_pid_uses_local_mask_and_filters_zero_values() {
        let id = |client, mask, value| ClientIdValue {
            spec: ClientIdSpec { client, mask },
            value,
        };
        assert_eq!(
            parse_client_pid(&[id(0x200000, ClientIdMask::LOCAL_CLIENT_PID, vec![4321])]),
            Some(4321)
        );
        assert_eq!(
            parse_client_pid(&[id(
                0x200000,
                ClientIdMask::CLIENT_XID | ClientIdMask::LOCAL_CLIENT_PID,
                vec![0x200001, 4321]
            )]),
            Some(4321),
            "values follow the ascending set bits of the requested mask"
        );
        assert_eq!(
            parse_client_pid(&[id(0x200000, ClientIdMask::LOCAL_CLIENT_PID, vec![0])]),
            None
        );
        assert_eq!(
            parse_client_pid(&[id(0x200000, ClientIdMask::CLIENT_XID, vec![4321])]),
            None
        );
    }
}
