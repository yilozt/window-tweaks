//! X11 takeover helper for GNOME Shell 46-51 / Mutter 46-51.
//!
//! Mutter reads `_NET_WM_WINDOW_TAG` as an XA_STRING property on GNOME Shell
//! 49-51 and exposes it through `Meta.Window.get_tag()`. On GNOME Shell 46-48
//! the helper instead publishes XID-keyed entries over the inherited
//! `SSD_FRAME_TAG_FD` tag channel. `_MOTIF_WM_HINTS` (type `_MOTIF_WM_HINTS`,
//! format 32, five CARDINAL words) controls whether Mutter creates its own
//! server-side frame. This helper forces both properties on eligible managed
//! clients, saves the client's original motif state in a private backup
//! property for crash recovery, and restores everything on release or
//! shutdown.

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
        shape::{self, ConnectionExt as ShapeConnectionExt},
        xproto::{
            Atom, AtomEnum, ChangeWindowAttributesAux, ClipOrdering, ConfigureNotifyEvent,
            ConnectionExt as XprotoConnectionExt, EventMask, GetPropertyReply, PropMode, Rectangle,
            Window,
        },
    },
    rust_connection::RustConnection,
    wrapper::ConnectionExt as WrapperConnectionExt,
};

use {
    self::logic::{
        ManageState, MotifHints, NetWmWindowType, Op, OriginalMotif, Transition, WindowSnapshot,
    },
    crate::{debugln, tags::TagPublisher},
};

const PROPERTY_LONG_LENGTH: u32 = 4096;
const TAG_CLIENT_ID: u64 = 1;
const CONTROL_FD_ENV: &str = "SSD_FRAME_CONTROL_FD";
const INPUT_SHAPE_PROPERTY: &str = "_WINDOW_TWEAKS_INPUT_SHAPE";
const INPUT_SHAPE_MAGIC: u32 = 0x5754_4953; // "WTIS"
const INPUT_SHAPE_VERSION: u32 = 1;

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
    input_shape: Atom,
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
            input_shape: intern(conn, INPUT_SHAPE_PROPERTY)?,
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct InputShapeState {
    top: u32,
    width: u16,
}

struct X11Helper {
    conn: RustConnection,
    root: Window,
    atoms: Atoms,
    clients: BTreeSet<Window>,
    windows: BTreeMap<Window, ManageState>,
    snapshots: BTreeMap<Window, WindowSnapshot>,
    input_shapes: BTreeMap<Window, InputShapeState>,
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
    let mut words = Vec::with_capacity(value.len() / 4);
    for chunk in value.chunks(4) {
        let Ok(bytes) = <[u8; 4]>::try_from(chunk) else {
            break;
        };
        words.push(u32::from_ne_bytes(bytes));
    }
    words
}

fn parse_words<const N: usize>(value: &[u8]) -> Option<[u32; N]> {
    if value.len() != N * 4 {
        return None;
    }
    let mut words = [0; N];
    for (slot, chunk) in words.iter_mut().zip(value.chunks(4)) {
        *slot = u32::from_ne_bytes(chunk.try_into().ok()?);
    }
    Some(words)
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
    if reply.type_ != motif || reply.format != 32 {
        return None;
    }
    let words = parse_words::<5>(&reply.value)?;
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
    if reply.type_ != Atom::from(AtomEnum::CARDINAL) || reply.format != 32 {
        return BackupRead::Invalid;
    }
    let Some(words) = parse_words::<8>(&reply.value) else {
        return BackupRead::Invalid;
    };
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

fn transient_dependents(
    snapshots: &BTreeMap<Window, WindowSnapshot>,
    exclude: Option<Window>,
) -> Vec<Window> {
    snapshots
        .iter()
        .filter(|(_, snapshot)| snapshot.transient_target.is_some())
        .map(|(&window, _)| window)
        .filter(|window| Some(*window) != exclude)
        .collect()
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

fn encode_input_shape(state: InputShapeState) -> [u32; 4] {
    [
        INPUT_SHAPE_MAGIC,
        INPUT_SHAPE_VERSION,
        state.top,
        u32::from(state.width),
    ]
}

fn parse_input_shape(
    reply: Option<&GetPropertyReply>,
    input_shape: Atom,
) -> Option<InputShapeState> {
    let reply = reply?;
    if reply.type_ != input_shape || reply.format != 32 {
        return None;
    }
    let words = parse_words::<4>(&reply.value)?;
    if words[0] != INPUT_SHAPE_MAGIC || words[1] != INPUT_SHAPE_VERSION || words[2] == 0 {
        return None;
    }
    let width = u16::try_from(words[3]).ok().filter(|width| *width > 0)?;
    Some(InputShapeState {
        top: words[2],
        width,
    })
}

fn shape_input_rect(
    conn: &RustConnection,
    operation: shape::SO,
    window: Window,
    width: u16,
    top: u32,
) -> Result<(), String> {
    if top == 0 || width == 0 {
        return Ok(());
    }
    let height = top.min(u32::from(u16::MAX)) as u16;
    conn.shape_rectangles(
        operation,
        shape::SK::INPUT,
        ClipOrdering::UNSORTED,
        window,
        0,
        0,
        &[Rectangle {
            x: 0,
            y: 0,
            width,
            height,
        }],
    )
    .map_err(|error| format!("X11 shape_rectangles 0x{window:x}: {error}"))
    .map(|_| ())
}

fn input_shape_property(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<Option<InputShapeState>, String> {
    let reply = get_property_raw(conn, window, atoms.input_shape, AtomEnum::CARDINAL.into())?;
    Ok(parse_input_shape(reply.as_ref(), atoms.input_shape))
}

fn write_input_shape_property(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
    state: InputShapeState,
) -> Result<(), String> {
    conn.change_property32(
        PropMode::REPLACE,
        window,
        atoms.input_shape,
        AtomEnum::CARDINAL,
        &encode_input_shape(state),
    )
    .map_err(|error| format!("X11 set input shape backup 0x{window:x}: {error}"))
    .map(|_| ())
}

fn delete_input_shape_property(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<(), String> {
    conn.delete_property(window, atoms.input_shape)
        .map_err(|error| format!("X11 delete input shape backup 0x{window:x}: {error}"))
        .map(|_| ())
}

fn restore_input_shape_raw(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<(), String> {
    let Some(state) = input_shape_property(conn, atoms, window)? else {
        return Ok(());
    };
    shape_input_rect(conn, shape::SO::UNION, window, state.width, state.top)?;
    delete_input_shape_property(conn, atoms, window)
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
            input_shapes: BTreeMap::new(),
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

    fn window_geometry(&self, window: Window) -> Result<Option<(u16, u16)>, String> {
        let cookie = self
            .conn
            .get_geometry(window)
            .map_err(|error| format!("X11 get_geometry 0x{window:x}: {error}"))?;
        let reply = reply_or_none(cookie.reply(), &format!("get_geometry 0x{window:x}"))?;
        Ok(reply.map(|reply| (reply.width, reply.height)))
    }

    fn set_input_exclusion(&mut self, window: Window, top: u32) -> Result<(), String> {
        let previous = self
            .input_shapes
            .get(&window)
            .copied()
            .or(input_shape_property(&self.conn, &self.atoms, window)?);
        let had_previous = previous.is_some();
        if let Some(previous) = previous {
            shape_input_rect(
                &self.conn,
                shape::SO::UNION,
                window,
                previous.width,
                previous.top,
            )?;
            self.input_shapes.remove(&window);
            delete_input_shape_property(&self.conn, &self.atoms, window)?;
        }
        if top == 0 {
            if had_previous {
                debugln!("[decor] x11 input shape 0x{window:x} clear");
            }
            connector_flush(&self.conn)?;
            return Ok(());
        }
        let Some((width, height)) = self.window_geometry(window)? else {
            return Ok(());
        };
        let top = top.min(u32::from(height));
        if width == 0 || top == 0 {
            connector_flush(&self.conn)?;
            return Ok(());
        }
        let state = InputShapeState { top, width };
        shape_input_rect(
            &self.conn,
            shape::SO::SUBTRACT,
            window,
            state.width,
            state.top,
        )?;
        write_input_shape_property(&self.conn, &self.atoms, window, state)?;
        self.input_shapes.insert(window, state);
        connector_flush(&self.conn)?;
        debugln!("[decor] x11 input shape 0x{window:x} top={top}");
        Ok(())
    }

    fn clear_input_exclusion(&mut self, window: Window) -> Result<(), String> {
        self.set_input_exclusion(window, 0)
    }

    fn update_input_shape_geometry(
        &mut self,
        window: Window,
        width: u16,
        height: u16,
    ) -> Result<(), String> {
        let Some(previous) = self.input_shapes.get(&window).copied() else {
            return Ok(());
        };
        if previous.width == width {
            return Ok(());
        }
        shape_input_rect(
            &self.conn,
            shape::SO::UNION,
            window,
            previous.width,
            previous.top,
        )?;
        let top = previous.top.min(u32::from(height));
        if width == 0 || top == 0 {
            self.input_shapes.remove(&window);
            delete_input_shape_property(&self.conn, &self.atoms, window)?;
            connector_flush(&self.conn)?;
            return Ok(());
        }
        let state = InputShapeState { top, width };
        shape_input_rect(
            &self.conn,
            shape::SO::SUBTRACT,
            window,
            state.width,
            state.top,
        )?;
        write_input_shape_property(&self.conn, &self.atoms, window, state)?;
        self.input_shapes.insert(window, state);
        connector_flush(&self.conn)?;
        Ok(())
    }

    fn publish_tag_entry(&self, window: Window) {
        if !self.publisher.is_enabled() {
            return;
        }
        if matches!(self.windows.get(&window), Some(ManageState::TakenOver(_))) {
            self.publisher
                .set_xid_entry(TAG_CLIENT_ID, u64::from(window), Some(logic::TAG_SSD));
        } else {
            self.publisher.remove(TAG_CLIENT_ID, u64::from(window));
        }
    }

    fn clear_window_state(&mut self, window: Window) {
        self.publisher.remove(TAG_CLIENT_ID, u64::from(window));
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

    fn snapshot(&self, window: Window) -> Result<Option<WindowSnapshot>, String> {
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

        Ok(Some(WindowSnapshot {
            window_type,
            has_transient_for,
            transient_target: transient,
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
        let membership_changed = self.clients != list;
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
        let dependents = if membership_changed {
            transient_dependents(&self.snapshots, None)
        } else {
            Vec::new()
        };
        for window in list {
            if !self.windows.contains_key(&window) {
                self.add_window(window)?;
            }
        }
        for window in dependents {
            if self.windows.contains_key(&window) {
                self.reconcile(window)?;
            }
        }
        Ok(())
    }

    fn reconcile_transient_dependents(&mut self, exclude: Option<Window>) -> Result<(), String> {
        for window in transient_dependents(&self.snapshots, exclude) {
            if self.windows.contains_key(&window) {
                self.reconcile(window)?;
            }
        }
        Ok(())
    }

    fn unmanage_window(&mut self, window: Window) -> Result<(), String> {
        let Some(state) = self.windows.remove(&window) else {
            return Ok(());
        };
        self.clear_input_exclusion(window)?;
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
        let Some(snapshot) = self.snapshot(window)? else {
            self.windows.remove(&window);
            self.clear_window_state(window);
            return Ok(());
        };
        self.snapshots.insert(window, snapshot);
        self.apply_snapshot(window, state, snapshot)
    }

    fn apply_snapshot(
        &mut self,
        window: Window,
        state: ManageState,
        snapshot: WindowSnapshot,
    ) -> Result<(), String> {
        let transition = logic::decide(snapshot, state);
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
                debugln!("[decor] x11 release window=0x{window:x}");
            }
        }
        self.publish_tag_entry(window);
        connector_flush(&self.conn)?;
        Ok(())
    }

    fn handle_configure_notify(&mut self, event: ConfigureNotifyEvent) -> Result<(), String> {
        let window = event.window;
        self.update_input_shape_geometry(window, event.width, event.height)?;
        let Some(&state) = self.windows.get(&window) else {
            return Ok(());
        };
        if matches!(state, ManageState::TakenOver(_)) {
            return Ok(());
        }
        let Some(cached) = self.snapshots.get_mut(&window) else {
            return self.reconcile(window);
        };
        let new_width = u32::from(event.width);
        let new_height = u32::from(event.height);
        let size_changed = cached.width != new_width || cached.height != new_height;
        cached.width = new_width;
        cached.height = new_height;
        let snapshot = *cached;
        if !size_changed {
            return Ok(());
        }
        self.apply_snapshot(window, state, snapshot)
    }

    fn forget_window(&mut self, window: Window) {
        self.windows.remove(&window);
        self.clients.remove(&window);
        self.input_shapes.remove(&window);
        self.clear_window_state(window);
    }

    fn handle_control_line(&mut self, line: &str) -> Result<(), String> {
        let mut parts = line.split_whitespace();
        let Some(command) = parts.next() else {
            return Ok(());
        };
        let parse_window = |value: &str| {
            if let Some(hex) = value.strip_prefix("0x") {
                u32::from_str_radix(hex, 16).ok()
            } else {
                value.parse::<u32>().ok()
            }
        };
        match (command, parts.next(), parts.next(), parts.next()) {
            ("shape", Some(window), Some(top), None) => {
                let Some(window) = parse_window(window) else {
                    debugln!("[decor] x11 control: invalid window {window}");
                    return Ok(());
                };
                let Some(top) = top.parse::<u32>().ok() else {
                    debugln!("[decor] x11 control: invalid top {top}");
                    return Ok(());
                };
                self.set_input_exclusion(window, top)?;
            }
            _ => debugln!("[decor] x11 control: ignored {line}"),
        }
        Ok(())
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
                } else if event.atom == Atom::from(AtomEnum::WM_TRANSIENT_FOR) {
                    self.reconcile(event.window)?;
                    self.reconcile_transient_dependents(Some(event.window))?;
                } else if event.atom == self.atoms.motif
                    || event.atom == self.atoms.tag
                    || event.atom == self.atoms.wm_type
                    || event.atom == self.atoms.wm_state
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
        let mut shape_windows: BTreeSet<Window> = self.clients.clone();
        shape_windows.extend(self.input_shapes.keys().copied());
        for window in shape_windows {
            if let Err(error) = self.clear_input_exclusion(window) {
                debugln!("[decor] x11 shutdown input shape 0x{window:x}: {error}");
            }
        }
        let windows: Vec<(Window, ManageState)> = self
            .windows
            .iter()
            .map(|(&window, &state)| (window, state))
            .collect();
        let mut restores: Vec<(Window, [Op; 3])> = Vec::new();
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
                restores.push((window, ops));
            }
        }
        // Drop every tag-channel entry before applying X11 restores so older
        // Shell versions never publish a live tag for an already-restored frame.
        self.publisher.flush();
        for (window, ops) in restores {
            if let Err(error) = self.apply_ops(window, &ops) {
                debugln!("[decor] x11 shutdown release 0x{window:x}: {error}");
            } else {
                debugln!("[decor] x11 shutdown release window=0x{window:x}");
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
    restore_input_shape_raw(conn, atoms, window)?;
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
    let control_fd = env::var(CONTROL_FD_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<i32>().ok())
        .filter(|fd| *fd > 2);
    let mut control_open = control_fd.is_some();
    let mut control_buffer = Vec::new();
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

        let mut pollfds = [
            uapi::c::pollfd {
                fd,
                events: uapi::c::POLLIN,
                revents: 0,
            },
            uapi::c::pollfd {
                fd: control_fd.unwrap_or(-1),
                events: uapi::c::POLLIN,
                revents: 0,
            },
        ];
        let poll_count = if control_open { 2 } else { 1 };
        match uapi::poll(&mut pollfds[..poll_count], 100) {
            Ok(_) => {}
            Err(error) if error == uapi::Errno(uapi::c::EINTR) => continue,
            Err(error) => return Err(format!("poll X11 connection: {error}")),
        }
        if pollfds[0].revents & (uapi::c::POLLERR | uapi::c::POLLHUP | uapi::c::POLLNVAL) != 0 {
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
        if control_open {
            let revents = pollfds[1].revents;
            if revents & uapi::c::POLLIN != 0 {
                let mut bytes = [0u8; 1024];
                match uapi::read(control_fd.unwrap(), &mut bytes) {
                    Ok([]) => control_open = false,
                    Ok(bytes_read) => {
                        control_buffer.extend_from_slice(bytes_read);
                        while let Some(pos) = control_buffer.iter().position(|b| *b == b'\n') {
                            let line: Vec<u8> = control_buffer.drain(..=pos).collect();
                            let line = String::from_utf8_lossy(&line);
                            if let Err(error) = helper.handle_control_line(line.trim_end()) {
                                debugln!("[decor] x11 control error: {error}");
                            }
                        }
                    }
                    Err(error) if error == uapi::Errno(uapi::c::EINTR) => {}
                    Err(_) => control_open = false,
                }
            } else if revents & (uapi::c::POLLERR | uapi::c::POLLHUP | uapi::c::POLLNVAL) != 0 {
                control_open = false;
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

    fn snapshot_with_transient(transient_target: Option<Window>) -> WindowSnapshot {
        WindowSnapshot {
            window_type: logic::WindowType::Normal,
            has_transient_for: transient_target.is_some(),
            transient_target,
            state_skip_taskbar: false,
            motif: None,
            tag_is_ssd: false,
            width: logic::MIN_WIDTH,
            height: logic::MIN_HEIGHT,
        }
    }

    #[test]
    fn transient_dependents_include_only_snapshots_with_a_raw_target() {
        let mut snapshots = BTreeMap::new();
        snapshots.insert(1, snapshot_with_transient(Some(10)));
        snapshots.insert(2, snapshot_with_transient(None));
        snapshots.insert(3, snapshot_with_transient(Some(20)));
        assert_eq!(transient_dependents(&snapshots, None), vec![1, 3]);
        assert_eq!(transient_dependents(&snapshots, Some(1)), vec![3]);
    }

    #[test]
    fn input_shape_backup_round_trips_and_rejects_invalid_words() {
        let atom = Atom::from(321u32);
        let state = InputShapeState {
            top: 37,
            width: 420,
        };
        let reply = property_reply(atom, 32, words_bytes(&encode_input_shape(state)));
        assert_eq!(parse_input_shape(Some(&reply), atom), Some(state));

        let wrong_type = Atom::from(322u32);
        assert_eq!(parse_input_shape(Some(&reply), wrong_type), None);
        assert_eq!(
            parse_input_shape(Some(&property_reply(atom, 8, vec![0; 16])), atom),
            None
        );
        for words in [
            [0, 1, 37, 420],
            [INPUT_SHAPE_MAGIC, 2, 37, 420],
            [INPUT_SHAPE_MAGIC, 1, 0, 420],
            [INPUT_SHAPE_MAGIC, 1, 37, 0],
        ] {
            let reply = property_reply(atom, 32, words_bytes(&words));
            assert_eq!(parse_input_shape(Some(&reply), atom), None);
        }
    }
}
