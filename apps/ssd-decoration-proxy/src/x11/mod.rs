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
    errors::ReplyError,
    protocol::{
        Event,
        xproto::{
            Atom, AtomEnum, ChangeWindowAttributesAux, ConnectionExt as XprotoConnectionExt,
            EventMask, GetPropertyReply, PropMode, Window,
        },
    },
    rust_connection::RustConnection,
    wrapper::ConnectionExt as WrapperConnectionExt,
};

use self::logic::{
    ManageState, MotifHints, NetWmWindowType, Op, OriginalMotif, Transition, WindowSnapshot,
};
use crate::debugln;

const PROPERTY_LONG_LENGTH: u32 = 4096;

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
            type_normal: intern(conn, "_NET_WM_WINDOW_TYPE_NORMAL")?,
            type_dialog: intern(conn, "_NET_WM_WINDOW_TYPE_DIALOG")?,
            ineligible_types,
        })
    }
}

struct X11Helper {
    conn: RustConnection,
    root: Window,
    atoms: Atoms,
    clients: BTreeSet<Window>,
    windows: BTreeMap<Window, ManageState>,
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

fn get_property_raw(
    conn: &RustConnection,
    window: Window,
    property: Atom,
    request_type: Atom,
) -> Result<Option<GetPropertyReply>, String> {
    let cookie = conn
        .get_property(
            false,
            window,
            property,
            request_type,
            0,
            PROPERTY_LONG_LENGTH,
        )
        .map_err(|error| format!("X11 get_property 0x{window:x}: {error}"))?;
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
        let reply = self.get_property(window, self.atoms.motif, self.atoms.motif)?;
        Ok(parse_motif(reply.as_ref(), self.atoms.motif))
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

    fn snapshot(&self, window: Window) -> Result<Option<WindowSnapshot>, String> {
        let geometry_cookie = self
            .conn
            .get_geometry(window)
            .map_err(|error| format!("X11 get_geometry 0x{window:x}: {error}"))?;
        let Some(geometry) = reply_or_none(
            geometry_cookie.reply(),
            &format!("get_geometry 0x{window:x}"),
        )?
        else {
            return Ok(None);
        };

        let type_reply = self.get_property(window, self.atoms.wm_type, AtomEnum::ATOM.into())?;
        let state_reply = self.get_property(window, self.atoms.wm_state, AtomEnum::ATOM.into())?;
        let transient_reply = self.get_property(
            window,
            AtomEnum::WM_TRANSIENT_FOR.into(),
            AtomEnum::WINDOW.into(),
        )?;
        let motif_reply = self.get_property(window, self.atoms.motif, self.atoms.motif)?;
        let tag_reply = self.get_property(window, self.atoms.tag, AtomEnum::STRING.into())?;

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

        Ok(Some(WindowSnapshot {
            window_type,
            has_transient_for,
            state_skip_taskbar,
            motif: parse_motif(motif_reply.as_ref(), self.atoms.motif),
            tag_is_ssd: parse_tag_is_ssd(tag_reply.as_ref()),
            width: geometry.width.into(),
            height: geometry.height.into(),
        }))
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
        if let ManageState::TakenOver(original) = state {
            let current = self.read_motif(window)?;
            let intent = if current == Some(original.forced_hints()) {
                original
            } else {
                OriginalMotif { hints: current }
            };
            self.apply_ops(window, &logic::release_ops(intent))?;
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
            self.apply_ops(window, &logic::invalid_backup_cleanup_ops())?;
            connector_flush(&self.conn)?;
        }

        self.windows.insert(window, state);
        self.reconcile(window)
    }

    fn reconcile(&mut self, window: Window) -> Result<(), String> {
        let Some(&state) = self.windows.get(&window) else {
            return Ok(());
        };
        let Some(snapshot) = self.snapshot(window)? else {
            self.windows.remove(&window);
            return Ok(());
        };
        match logic::decide(snapshot, state) {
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
                debugln!("[decor] x11 release window=0x{window:x}");
            }
        }
        connector_flush(&self.conn)?;
        Ok(())
    }

    fn forget_window(&mut self, window: Window) {
        self.windows.remove(&window);
        self.clients.remove(&window);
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
                if self.windows.contains_key(&event.window) {
                    self.reconcile(event.window)?;
                }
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
        for (&window, state) in &self.windows {
            if let ManageState::TakenOver(original) = *state {
                if let Err(error) = self.apply_ops(window, &logic::release_ops(original)) {
                    debugln!("[decor] x11 shutdown release 0x{window:x}: {error}");
                } else {
                    debugln!("[decor] x11 shutdown release window=0x{window:x}");
                }
            }
        }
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
    let ops = match parse_backup(backup_reply.as_ref()) {
        BackupRead::Absent => return Ok(()),
        BackupRead::Valid(original) => {
            debugln!("[decor] x11 restore window=0x{window:x}");
            logic::release_ops(original)
        }
        BackupRead::Invalid => {
            debugln!("[decor] x11 invalid backup restore window=0x{window:x}");
            logic::invalid_backup_cleanup_ops()
        }
    };
    apply_ops_raw(conn, atoms, window, &ops)
}

pub(crate) fn restore() -> Result<(), String> {
    let (conn, screen_num) = connect_display()?;
    let root = root_for_screen(&conn, screen_num)?;
    let atoms = Atoms::load(&conn)?;
    for window in read_client_list_raw(&conn, root, &atoms)? {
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
}
