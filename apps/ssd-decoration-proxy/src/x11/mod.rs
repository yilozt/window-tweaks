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

mod client_pixels;
mod corner_shape;
mod decor;
mod logic;

use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    os::fd::AsRawFd,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

use x11rb::{
    connection::Connection,
    cookie::Cookie,
    errors::ReplyError,
    protocol::{
        Event, composite, damage,
        shape::{self, ConnectionExt as ShapeConnectionExt},
        xfixes,
        xproto::{
            Atom, AtomEnum, ChangeWindowAttributesAux, ClipOrdering, ConfigureNotifyEvent,
            ConnectionExt as XprotoConnectionExt, EventMask, GetPropertyReply, ImageFormat,
            PropMode, Rectangle, Window,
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
const INPUT_SHAPE_VERSION: u32 = 4;
const INPUT_SHAPE_KIND_DEFAULT: u32 = 0;
const INPUT_SHAPE_KIND_RECTS: u32 = 1;
const MAX_INPUT_SHAPE_RECTS: usize = 32;
const MAX_INPUT_SHAPE_ORIGINAL_RECTS: usize = (PROPERTY_LONG_LENGTH as usize - 4) / 4;
const BOUNDING_SHAPE_PROPERTY: &str = "_WINDOW_TWEAKS_BOUNDING_SHAPE";
const BOUNDING_SHAPE_MAGIC: u32 = 0x5754_4253; // "WTBS"
const BOUNDING_SHAPE_VERSION: u32 = 1;
const OPAQUE_REGION_PROPERTY: &str = "_WINDOW_TWEAKS_OPAQUE_REGION";
const OPAQUE_REGION_MAGIC: u32 = 0x5754_4f50; // "WTO P" -> "WTOP"
const OPAQUE_REGION_VERSION: u32 = 1;
const OPAQUE_REGION_KIND_ABSENT: u32 = 0;
const OPAQUE_REGION_KIND_RECTS: u32 = 1;
const RENDER_FD_ENV: &str = "SSD_FRAME_RENDER_FD";
const RENDER_MAGIC: &[u8; 4] = b"WTRD";
const RENDER_VERSION: u16 = 2;
const RENDER_WRITE_TIMEOUT: Duration = Duration::from_millis(5000);
const MAX_CONTROL_LINE_BYTES: usize = 8192;
const MAX_SHAPE_RADIUS: u16 = 64;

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
    bounding_shape: Atom,
    opaque_region: Atom,
    net_wm_opaque_region: Atom,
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
            bounding_shape: intern(conn, BOUNDING_SHAPE_PROPERTY)?,
            opaque_region: intern(conn, OPAQUE_REGION_PROPERTY)?,
            net_wm_opaque_region: intern(conn, "_NET_WM_OPAQUE_REGION")?,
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

#[derive(Clone)]
enum InputShapeBackup {
    Default,
    Rects(Vec<Rectangle>),
}

#[derive(Clone)]
struct InputShapeState {
    rects: Vec<Rectangle>,
    original: InputShapeBackup,
}

#[derive(Clone)]
struct BoundingShapeState {
    spec: corner_shape::ShapeSpec,
    applied: Vec<Rectangle>,
    /// Empty means the client had the default full-window bounding shape.
    original: Vec<Rectangle>,
    opaque_original: Option<OpaqueRegionBackup>,
}

#[derive(Clone, Debug)]
enum OpaqueRegionBackup {
    Absent,
    Rects(Vec<Rectangle>),
}

struct CornerMonitor {
    damage: damage::Damage,
    pixmap: u32,
    pixmap_size: (u16, u16),
    visual: u32,
    request: decor::DecorRequest,
    base_corners: Vec<BaseCorner>,
    corner_content_ready: bool,
    proxy_active: bool,
}

#[derive(Clone)]
struct BaseCorner {
    corner: usize,
    x: u32,
    y: u32,
    pixels: decor::ClientPixels,
}

struct CornerFrame {
    kind: u16,
    texture: decor::DecorTexture,
}

struct X11Helper {
    conn: RustConnection,
    root: Window,
    atoms: Atoms,
    clients: BTreeSet<Window>,
    windows: BTreeMap<Window, ManageState>,
    snapshots: BTreeMap<Window, WindowSnapshot>,
    input_shapes: BTreeMap<Window, InputShapeState>,
    bounding_shapes: BTreeMap<Window, BoundingShapeState>,
    corner_monitors: BTreeMap<Window, CornerMonitor>,
    dirty_corners: BTreeSet<Window>,
    corner_extensions_available: Option<bool>,
    screen_num: usize,
    render_fd: Option<i32>,
    decor_renderer: Option<decor::DecorRenderer>,
    render_failed: bool,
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

fn encode_input_shape_backup(original: &InputShapeBackup) -> Vec<u32> {
    let (kind, rects): (u32, &[Rectangle]) = match original {
        InputShapeBackup::Default => (INPUT_SHAPE_KIND_DEFAULT, &[]),
        InputShapeBackup::Rects(rects) if rects.len() <= MAX_INPUT_SHAPE_ORIGINAL_RECTS => {
            (INPUT_SHAPE_KIND_RECTS, rects.as_slice())
        }
        InputShapeBackup::Rects(_) => (INPUT_SHAPE_KIND_DEFAULT, &[]),
    };
    let mut words = Vec::with_capacity(4 + rects.len() * 4);
    words.extend([
        INPUT_SHAPE_MAGIC,
        INPUT_SHAPE_VERSION,
        kind,
        rects.len() as u32,
    ]);
    for rect in rects {
        words.extend([
            u32::from(rect.x as u16),
            u32::from(rect.y as u16),
            u32::from(rect.width),
            u32::from(rect.height),
        ]);
    }
    words
}

fn parse_input_shape_backup(reply: Option<&GetPropertyReply>) -> Option<InputShapeBackup> {
    let reply = reply?;
    if reply.type_ != AtomEnum::CARDINAL.into() || reply.format != 32 {
        return None;
    }
    let words = parse_u32s(&reply.value);
    if words.len() < 2 || words[0] != INPUT_SHAPE_MAGIC {
        return None;
    }
    if words[1] == 3 {
        return (words.len() == 2).then_some(InputShapeBackup::Default);
    }
    if words.len() < 4 || words[1] != INPUT_SHAPE_VERSION {
        return None;
    }
    let kind = words[2];
    let count = words[3] as usize;
    match kind {
        INPUT_SHAPE_KIND_DEFAULT if count == 0 && words.len() == 4 => {
            Some(InputShapeBackup::Default)
        }
        INPUT_SHAPE_KIND_RECTS
            if count <= MAX_INPUT_SHAPE_ORIGINAL_RECTS && words.len() == 4 + count * 4 =>
        {
            let mut rects = Vec::with_capacity(count);
            for chunk in words[4..].as_chunks::<4>().0 {
                rects.push(Rectangle {
                    x: chunk[0] as u16 as i16,
                    y: chunk[1] as u16 as i16,
                    width: chunk[2] as u16,
                    height: chunk[3] as u16,
                });
            }
            Some(InputShapeBackup::Rects(rects))
        }
        _ => None,
    }
}

fn reset_input_shape(conn: &RustConnection, window: Window) -> Result<(), String> {
    conn.shape_mask(shape::SO::SET, shape::SK::INPUT, window, 0, 0, 0u32)
        .map_err(|error| format!("X11 shape_mask reset 0x{window:x}: {error}"))
        .map(|_| ())
}

fn apply_input_shape_backup(
    conn: &RustConnection,
    window: Window,
    original: &InputShapeBackup,
) -> Result<(), String> {
    match original {
        InputShapeBackup::Default => reset_input_shape(conn, window),
        InputShapeBackup::Rects(rects) => conn
            .shape_rectangles(
                shape::SO::SET,
                shape::SK::INPUT,
                ClipOrdering::UNSORTED,
                window,
                0,
                0,
                rects,
            )
            .map_err(|error| format!("X11 shape_rectangles restore 0x{window:x}: {error}"))
            .map(|_| ()),
    }
}

fn capture_input_shape(
    conn: &RustConnection,
    window: Window,
    width: u16,
    height: u16,
) -> Result<InputShapeBackup, String> {
    let cookie = conn
        .shape_get_rectangles(window, shape::SK::INPUT)
        .map_err(|error| format!("X11 shape_get_rectangles 0x{window:x}: {error}"))?;
    let reply = reply_or_none(
        cookie.reply(),
        &format!("shape_get_rectangles 0x{window:x}"),
    )?;
    let Some(reply) = reply else {
        return Ok(InputShapeBackup::Default);
    };
    if reply.rectangles.len() == 1
        && reply.rectangles[0].x == 0
        && reply.rectangles[0].y == 0
        && reply.rectangles[0].width == width
        && reply.rectangles[0].height == height
    {
        Ok(InputShapeBackup::Default)
    } else {
        Ok(InputShapeBackup::Rects(reply.rectangles))
    }
}

fn shape_input_subtract(
    conn: &RustConnection,
    window: Window,
    rects: &[Rectangle],
) -> Result<(), String> {
    if rects.is_empty() {
        return Ok(());
    }
    conn.shape_rectangles(
        shape::SO::SUBTRACT,
        shape::SK::INPUT,
        ClipOrdering::UNSORTED,
        window,
        0,
        0,
        rects,
    )
    .map_err(|error| format!("X11 shape_rectangles 0x{window:x}: {error}"))
    .map(|_| ())
}

fn clip_input_shape_rect(rect: Rectangle, width: u16, height: u16) -> Option<Rectangle> {
    let max_x = i32::from(width);
    let max_y = i32::from(height);
    let left = i32::from(rect.x).clamp(0, max_x);
    let top = i32::from(rect.y).clamp(0, max_y);
    let right = (i32::from(rect.x) + i32::from(rect.width)).clamp(left, max_x);
    let bottom = (i32::from(rect.y) + i32::from(rect.height)).clamp(top, max_y);
    if right <= left || bottom <= top {
        return None;
    }
    Some(Rectangle {
        x: left as i16,
        y: top as i16,
        width: (right - left) as u16,
        height: (bottom - top) as u16,
    })
}

fn read_input_shape_backup(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<Option<InputShapeBackup>, String> {
    let reply = get_property_raw(conn, window, atoms.input_shape, AtomEnum::CARDINAL.into())?;
    Ok(parse_input_shape_backup(reply.as_ref()))
}

fn write_input_shape_property(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
    original: &InputShapeBackup,
) -> Result<(), String> {
    let words = encode_input_shape_backup(original);
    conn.change_property32(
        PropMode::REPLACE,
        window,
        atoms.input_shape,
        AtomEnum::CARDINAL,
        &words,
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
    let Some(original) = read_input_shape_backup(conn, atoms, window)? else {
        return Ok(());
    };
    apply_input_shape_backup(conn, window, &original)?;
    delete_input_shape_property(conn, atoms, window)
}

fn encode_rect_backup(magic: u32, version: u32, rects: &[Rectangle]) -> Vec<u32> {
    let rects = if rects.len() <= MAX_INPUT_SHAPE_ORIGINAL_RECTS {
        rects
    } else {
        &[]
    };
    let kind = if rects.is_empty() {
        INPUT_SHAPE_KIND_DEFAULT
    } else {
        INPUT_SHAPE_KIND_RECTS
    };
    let mut words = Vec::with_capacity(4 + rects.len() * 4);
    words.extend([magic, version, kind, rects.len() as u32]);
    for rect in rects {
        words.extend([
            u32::from(rect.x as u16),
            u32::from(rect.y as u16),
            u32::from(rect.width),
            u32::from(rect.height),
        ]);
    }
    words
}

fn parse_rect_backup(
    reply: Option<&GetPropertyReply>,
    magic: u32,
    version: u32,
) -> Option<Vec<Rectangle>> {
    let reply = reply?;
    if reply.type_ != AtomEnum::CARDINAL.into() || reply.format != 32 {
        return None;
    }
    let words = parse_u32s(&reply.value);
    if words.len() < 4 || words[0] != magic || words[1] != version {
        return None;
    }
    let kind = words[2];
    let count = words[3] as usize;
    match kind {
        INPUT_SHAPE_KIND_DEFAULT if count == 0 && words.len() == 4 => Some(Vec::new()),
        INPUT_SHAPE_KIND_RECTS
            if count <= MAX_INPUT_SHAPE_ORIGINAL_RECTS && words.len() == 4 + count * 4 =>
        {
            let mut rects = Vec::with_capacity(count);
            for chunk in words[4..].as_chunks::<4>().0 {
                rects.push(Rectangle {
                    x: chunk[0] as u16 as i16,
                    y: chunk[1] as u16 as i16,
                    width: chunk[2] as u16,
                    height: chunk[3] as u16,
                });
            }
            Some(rects)
        }
        _ => None,
    }
}

fn rects_equal(a: &[Rectangle], b: &[Rectangle]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(left, right)| {
            left.x == right.x
                && left.y == right.y
                && left.width == right.width
                && left.height == right.height
        })
}

fn shape_rects_are_full(rects: &[Rectangle], width: u16, height: u16) -> bool {
    rects.len() == 1
        && rects[0].x == 0
        && rects[0].y == 0
        && rects[0].width == width
        && rects[0].height == height
}

fn reset_bounding_shape(conn: &RustConnection, window: Window) -> Result<(), String> {
    conn.shape_mask(shape::SO::SET, shape::SK::BOUNDING, window, 0, 0, 0u32)
        .map_err(|error| format!("X11 bounding shape reset 0x{window:x}: {error}"))
        .map(|_| ())
}

fn apply_bounding_shape_backup(
    conn: &RustConnection,
    window: Window,
    original: &[Rectangle],
) -> Result<(), String> {
    if original.is_empty() {
        reset_bounding_shape(conn, window)
    } else {
        conn.shape_rectangles(
            shape::SO::SET,
            shape::SK::BOUNDING,
            ClipOrdering::UNSORTED,
            window,
            0,
            0,
            original,
        )
        .map_err(|error| format!("X11 bounding shape restore 0x{window:x}: {error}"))
        .map(|_| ())
    }
}

fn capture_bounding_shape(
    conn: &RustConnection,
    window: Window,
    width: u16,
    height: u16,
) -> Result<Vec<Rectangle>, String> {
    let cookie = conn
        .shape_get_rectangles(window, shape::SK::BOUNDING)
        .map_err(|error| format!("X11 shape_get_rectangles bounding 0x{window:x}: {error}"))?;
    let reply = reply_or_none(
        cookie.reply(),
        &format!("shape_get_rectangles bounding 0x{window:x}"),
    )?;
    let Some(reply) = reply else {
        return Ok(Vec::new());
    };
    if shape_rects_are_full(&reply.rectangles, width, height) {
        Ok(Vec::new())
    } else {
        Ok(reply.rectangles)
    }
}

fn read_bounding_shape_backup(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<Option<Vec<Rectangle>>, String> {
    let reply = get_property_raw(
        conn,
        window,
        atoms.bounding_shape,
        AtomEnum::CARDINAL.into(),
    )?;
    Ok(parse_rect_backup(
        reply.as_ref(),
        BOUNDING_SHAPE_MAGIC,
        BOUNDING_SHAPE_VERSION,
    ))
}

fn write_bounding_shape_property(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
    original: &[Rectangle],
) -> Result<(), String> {
    let words = encode_rect_backup(BOUNDING_SHAPE_MAGIC, BOUNDING_SHAPE_VERSION, original);
    conn.change_property32(
        PropMode::REPLACE,
        window,
        atoms.bounding_shape,
        AtomEnum::CARDINAL,
        &words,
    )
    .map_err(|error| format!("X11 set bounding shape backup 0x{window:x}: {error}"))
    .map(|_| ())
}

fn delete_bounding_shape_property(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<(), String> {
    conn.delete_property(window, atoms.bounding_shape)
        .map_err(|error| format!("X11 delete bounding shape backup 0x{window:x}: {error}"))
        .map(|_| ())
}

fn restore_bounding_shape_raw(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<(), String> {
    let Some(original) = read_bounding_shape_backup(conn, atoms, window)? else {
        return Ok(());
    };
    apply_bounding_shape_backup(conn, window, &original)?;
    delete_bounding_shape_property(conn, atoms, window)?;
    restore_opaque_region_raw(conn, atoms, window)
}

fn parse_opaque_rects(words: &[u32]) -> Vec<Rectangle> {
    let count = words.len() / 4;
    let mut rects = Vec::with_capacity(count);
    for chunk in words[..count * 4].as_chunks::<4>().0 {
        let width = chunk[2] as u16;
        let height = chunk[3] as u16;
        if width == 0 || height == 0 {
            continue;
        }
        rects.push(Rectangle {
            x: chunk[0] as u16 as i16,
            y: chunk[1] as u16 as i16,
            width,
            height,
        });
    }
    rects
}

fn read_opaque_region_raw(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<Option<Vec<Rectangle>>, String> {
    let reply = get_property_raw(
        conn,
        window,
        atoms.net_wm_opaque_region,
        AtomEnum::CARDINAL.into(),
    )?;
    let Some(reply) = reply else {
        return Ok(None);
    };
    if reply.type_ == 0 {
        return Ok(None);
    }
    if reply.type_ != AtomEnum::CARDINAL.into() || reply.format != 32 {
        return Ok(None);
    }
    let words = parse_u32s(&reply.value);
    if !words.len().is_multiple_of(4) {
        return Ok(None);
    }
    Ok(Some(parse_opaque_rects(&words)))
}

fn encode_rects_words(rects: &[Rectangle]) -> Vec<u32> {
    let mut words = Vec::with_capacity(rects.len() * 4);
    for rect in rects {
        words.extend([
            u32::from(rect.x as u16),
            u32::from(rect.y as u16),
            u32::from(rect.width),
            u32::from(rect.height),
        ]);
    }
    words
}

fn apply_opaque_rects(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
    rects: &[Rectangle],
) -> Result<(), String> {
    if rects.is_empty() {
        delete_opaque_region_property(conn, atoms, window)
    } else {
        let words = encode_rects_words(rects);
        conn.change_property32(
            PropMode::REPLACE,
            window,
            atoms.net_wm_opaque_region,
            AtomEnum::CARDINAL,
            &words,
        )
        .map_err(|error| format!("X11 set opaque region 0x{window:x}: {error}"))
        .map(|_| ())
    }
}

fn delete_opaque_region_property(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<(), String> {
    conn.delete_property(window, atoms.net_wm_opaque_region)
        .map_err(|error| format!("X11 delete opaque region 0x{window:x}: {error}"))
        .map(|_| ())
}

fn read_opaque_region_backup(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<Option<OpaqueRegionBackup>, String> {
    let reply = get_property_raw(conn, window, atoms.opaque_region, AtomEnum::CARDINAL.into())?;
    Ok(parse_opaque_region_backup(reply.as_ref()))
}

fn parse_opaque_region_backup(reply: Option<&GetPropertyReply>) -> Option<OpaqueRegionBackup> {
    let reply = reply?;
    if reply.type_ != AtomEnum::CARDINAL.into() || reply.format != 32 {
        return None;
    }
    let words = parse_u32s(&reply.value);
    if words.len() < 4 || words[0] != OPAQUE_REGION_MAGIC || words[1] != OPAQUE_REGION_VERSION {
        return None;
    }
    let kind = words[2];
    let count = words[3] as usize;
    match kind {
        OPAQUE_REGION_KIND_ABSENT if count == 0 && words.len() == 4 => {
            Some(OpaqueRegionBackup::Absent)
        }
        OPAQUE_REGION_KIND_RECTS
            if count <= MAX_INPUT_SHAPE_ORIGINAL_RECTS && words.len() == 4 + count * 4 =>
        {
            Some(OpaqueRegionBackup::Rects(parse_opaque_rects(&words[4..])))
        }
        _ => None,
    }
}

fn write_opaque_region_backup(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
    original: &OpaqueRegionBackup,
) -> Result<(), String> {
    let mut words = match original {
        OpaqueRegionBackup::Absent => vec![
            OPAQUE_REGION_MAGIC,
            OPAQUE_REGION_VERSION,
            OPAQUE_REGION_KIND_ABSENT,
            0,
        ],
        OpaqueRegionBackup::Rects(rects) => {
            let mut words = vec![
                OPAQUE_REGION_MAGIC,
                OPAQUE_REGION_VERSION,
                OPAQUE_REGION_KIND_RECTS,
                rects.len() as u32,
            ];
            words.extend(encode_rects_words(rects));
            words
        }
    };
    if words.len() > PROPERTY_LONG_LENGTH as usize {
        words = vec![
            OPAQUE_REGION_MAGIC,
            OPAQUE_REGION_VERSION,
            OPAQUE_REGION_KIND_ABSENT,
            0,
        ];
    }
    conn.change_property32(
        PropMode::REPLACE,
        window,
        atoms.opaque_region,
        AtomEnum::CARDINAL,
        &words,
    )
    .map_err(|error| format!("X11 set opaque region backup 0x{window:x}: {error}"))
    .map(|_| ())
}

fn delete_opaque_region_backup(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<(), String> {
    conn.delete_property(window, atoms.opaque_region)
        .map_err(|error| format!("X11 delete opaque region backup 0x{window:x}: {error}"))
        .map(|_| ())
}

fn restore_opaque_region_raw(
    conn: &RustConnection,
    atoms: &Atoms,
    window: Window,
) -> Result<(), String> {
    let Some(original) = read_opaque_region_backup(conn, atoms, window)? else {
        return Ok(());
    };
    delete_opaque_region_backup(conn, atoms, window)?;
    match original {
        OpaqueRegionBackup::Absent => delete_opaque_region_property(conn, atoms, window),
        OpaqueRegionBackup::Rects(rects) => apply_opaque_rects(conn, atoms, window, &rects),
    }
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
            bounding_shapes: BTreeMap::new(),
            corner_monitors: BTreeMap::new(),
            dirty_corners: BTreeSet::new(),
            corner_extensions_available: None,
            screen_num,
            render_fd: None,
            decor_renderer: None,
            render_failed: false,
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

    fn window_geometry_depth(&self, window: Window) -> Result<Option<(u16, u16, u8)>, String> {
        let cookie = self
            .conn
            .get_geometry(window)
            .map_err(|error| format!("X11 get_geometry 0x{window:x}: {error}"))?;
        let reply = reply_or_none(cookie.reply(), &format!("get_geometry 0x{window:x}"))?;
        Ok(reply.map(|reply| (reply.width, reply.height, reply.depth)))
    }

    fn set_bounding_shape(
        &mut self,
        window: Window,
        spec: Option<corner_shape::ShapeSpec>,
    ) -> Result<(), String> {
        let Some(spec) = spec else {
            return self.clear_bounding_shape(window);
        };
        let Some((width, height, depth)) = self.window_geometry_depth(window)? else {
            return Ok(());
        };
        if corner_shape::is_full_window_rectangle(width, height, spec) {
            return self.clear_bounding_shape(window);
        }
        let existing = self.bounding_shapes.remove(&window);
        let (original, opaque_original) = match existing {
            Some(state) => (state.original, state.opaque_original),
            None => {
                let original = match read_bounding_shape_backup(&self.conn, &self.atoms, window)? {
                    Some(original) => original,
                    None => {
                        let captured = capture_bounding_shape(&self.conn, window, width, height)?;
                        write_bounding_shape_property(&self.conn, &self.atoms, window, &captured)?;
                        captured
                    }
                };
                let opaque_original = if depth == 32 {
                    match read_opaque_region_backup(&self.conn, &self.atoms, window)? {
                        Some(backup) => Some(backup),
                        None => {
                            let backup =
                                match read_opaque_region_raw(&self.conn, &self.atoms, window)? {
                                    Some(rects) => OpaqueRegionBackup::Rects(rects),
                                    None => OpaqueRegionBackup::Absent,
                                };
                            write_opaque_region_backup(&self.conn, &self.atoms, window, &backup)?;
                            Some(backup)
                        }
                    }
                } else {
                    None
                };
                (original, opaque_original)
            }
        };

        let proxy_corners_ready = self
            .corner_monitors
            .get(&window)
            .is_some_and(|monitor| monitor.corner_content_ready);
        let rects = if proxy_corners_ready {
            corner_shape::shape_rectangles(width, height, spec)
        } else {
            original.clone()
        };
        if proxy_corners_ready && rects.is_empty() {
            debugln!("[decor] x11 bounding shape 0x{window:x} empty");
            return self.clear_bounding_shape(window);
        }

        if proxy_corners_ready {
            self.conn
                .shape_rectangles(
                    shape::SO::SET,
                    shape::SK::BOUNDING,
                    ClipOrdering::UNSORTED,
                    window,
                    0,
                    0,
                    &rects,
                )
                .map_err(|error| format!("X11 bounding shape 0x{window:x}: {error}"))?;
        } else {
            apply_bounding_shape_backup(&self.conn, window, &rects)?;
        }
        // The X server decomposes the overlapping cross rectangles into its
        // own rectangle list. Store that canonical region so the ShapeNotify
        // for this request matches instead of reapplying forever.
        let applied = capture_bounding_shape(&self.conn, window, width, height)?;

        if let Some(opaque_backup) = opaque_original.as_ref() {
            if proxy_corners_ready {
                let opaque = corner_shape::opaque_rectangles(width, height, spec);
                apply_opaque_rects(&self.conn, &self.atoms, window, &opaque)?;
            } else {
                match opaque_backup {
                    OpaqueRegionBackup::Absent => {
                        delete_opaque_region_property(&self.conn, &self.atoms, window)?
                    }
                    OpaqueRegionBackup::Rects(opaque) => {
                        apply_opaque_rects(&self.conn, &self.atoms, window, opaque)?
                    }
                }
            }
        }
        connector_flush(&self.conn)?;
        let count = applied.len();
        self.bounding_shapes.insert(
            window,
            BoundingShapeState {
                spec,
                applied,
                original,
                opaque_original,
            },
        );
        debugln!(
            "[decor] x11 bounding shape 0x{window:x} rects={count} proxy_corners={proxy_corners_ready} radii={:?} style={:?}",
            spec.radii,
            spec.style
        );
        self.refresh_input_exclusion(window)?;
        Ok(())
    }

    fn clear_bounding_shape(&mut self, window: Window) -> Result<(), String> {
        let had_state = self.bounding_shapes.remove(&window).is_some();
        let backup = read_bounding_shape_backup(&self.conn, &self.atoms, window)?;
        if had_state || backup.is_some() {
            restore_bounding_shape_raw(&self.conn, &self.atoms, window)?;
            connector_flush(&self.conn)?;
            debugln!("[decor] x11 bounding shape 0x{window:x} clear");
        }
        self.refresh_input_exclusion(window)?;
        Ok(())
    }

    fn reapply_bounding_shape(&mut self, window: Window) -> Result<(), String> {
        let Some(spec) = self.bounding_shapes.get(&window).map(|state| state.spec) else {
            return Ok(());
        };
        self.set_bounding_shape(window, Some(spec))
    }

    fn handle_shape_notify(&mut self, event: shape::NotifyEvent) -> Result<(), String> {
        if event.shape_kind != shape::SK::BOUNDING
            || !self.bounding_shapes.contains_key(&event.affected_window)
        {
            return Ok(());
        }
        let window = event.affected_window;
        let Some(state) = self.bounding_shapes.get(&window).cloned() else {
            return Ok(());
        };
        let Some((width, height, _)) = self.window_geometry_depth(window)? else {
            return Ok(());
        };
        let current = capture_bounding_shape(&self.conn, window, width, height)?;
        if rects_equal(&current, &state.applied) {
            return Ok(());
        }
        write_bounding_shape_property(&self.conn, &self.atoms, window, &current)?;
        let proxy_corners_ready = self
            .corner_monitors
            .get(&window)
            .is_some_and(|monitor| monitor.corner_content_ready);
        let rects = if proxy_corners_ready {
            corner_shape::shape_rectangles(width, height, state.spec)
        } else {
            current.clone()
        };
        if proxy_corners_ready {
            self.conn
                .shape_rectangles(
                    shape::SO::SET,
                    shape::SK::BOUNDING,
                    ClipOrdering::UNSORTED,
                    window,
                    0,
                    0,
                    &rects,
                )
                .map_err(|error| format!("X11 reapply bounding shape 0x{window:x}: {error}"))?;
        } else {
            apply_bounding_shape_backup(&self.conn, window, &current)?;
        }
        let applied = if proxy_corners_ready {
            capture_bounding_shape(&self.conn, window, width, height)?
        } else {
            current.clone()
        };
        if let Some(state) = self.bounding_shapes.get_mut(&window) {
            state.original = current;
            state.applied = applied;
        }
        connector_flush(&self.conn)?;
        debugln!("[decor] x11 client changed bounding shape 0x{window:x}; reapplied");
        Ok(())
    }

    fn corner_input_exclusions(&self, window: Window, width: u16, height: u16) -> Vec<Rectangle> {
        let Some(state) = self.bounding_shapes.get(&window) else {
            return Vec::new();
        };
        let proxy_corners_ready = self
            .corner_monitors
            .get(&window)
            .is_some_and(|monitor| monitor.corner_content_ready);
        if !proxy_corners_ready {
            return Vec::new();
        }
        corner_shape::input_exclusion_rectangles(width, height, state.spec)
    }

    fn set_input_exclusion(&mut self, window: Window, rects: Vec<Rectangle>) -> Result<(), String> {
        let existing = self.input_shapes.remove(&window);
        let backup = if existing.is_none() {
            read_input_shape_backup(&self.conn, &self.atoms, window)?
        } else {
            None
        };
        let had_helper_shape = existing.is_some() || backup.is_some();
        let geometry = self.window_geometry(window)?;
        let clipped: Vec<Rectangle> = if let Some((width, height)) = geometry {
            rects
                .iter()
                .filter_map(|rect| clip_input_shape_rect(*rect, width, height))
                .collect()
        } else {
            Vec::new()
        };
        let corner_rects = if let Some((width, height)) = geometry {
            self.corner_input_exclusions(window, width, height)
        } else {
            Vec::new()
        };
        if clipped.is_empty() && corner_rects.is_empty() {
            if !had_helper_shape {
                return Ok(());
            }
            let original = match (existing, backup) {
                (Some(state), _) => state.original,
                (None, Some(original)) => original,
                (None, None) => return Ok(()),
            };
            apply_input_shape_backup(&self.conn, window, &original)?;
            delete_input_shape_property(&self.conn, &self.atoms, window)?;
            connector_flush(&self.conn)?;
            debugln!("[decor] x11 input shape 0x{window:x} clear");
            return Ok(());
        }
        let Some((width, height)) = geometry else {
            return Ok(());
        };
        let original = match existing {
            Some(state) => state.original,
            None => match backup {
                Some(original) => original,
                None => capture_input_shape(&self.conn, window, width, height)?,
            },
        };
        let mut exclusions = clipped;
        let count = exclusions.len();
        let corner_count = corner_rects.len();
        exclusions.extend(corner_rects);
        write_input_shape_property(&self.conn, &self.atoms, window, &original)?;
        apply_input_shape_backup(&self.conn, window, &original)?;
        shape_input_subtract(&self.conn, window, &exclusions)?;
        self.input_shapes
            .insert(window, InputShapeState { rects, original });
        connector_flush(&self.conn)?;
        debugln!("[decor] x11 input shape 0x{window:x} rects={count} corners={corner_count}");
        Ok(())
    }

    fn refresh_input_exclusion(&mut self, window: Window) -> Result<(), String> {
        let rects = self
            .input_shapes
            .get(&window)
            .map(|state| state.rects.clone())
            .unwrap_or_default();
        self.set_input_exclusion(window, rects)
    }

    fn clear_input_exclusion(&mut self, window: Window) -> Result<(), String> {
        self.set_input_exclusion(window, Vec::new())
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
        self.clear_corner_monitor(window)?;
        let Some(state) = self.windows.remove(&window) else {
            return Ok(());
        };
        self.clear_input_exclusion(window)?;
        self.clear_bounding_shape(window)?;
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
        self.conn
            .shape_select_input(window, true)
            .map_err(|error| format!("X11 select client shape events 0x{window:x}: {error}"))?;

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
        if self.input_shapes.contains_key(&window) {
            self.refresh_input_exclusion(window)?;
        }
        let corner_size_changed = self
            .corner_monitors
            .get(&window)
            .is_some_and(|monitor| monitor.pixmap_size != (event.width, event.height));
        if corner_size_changed {
            if let Some(monitor) = self.corner_monitors.get_mut(&window) {
                monitor.corner_content_ready = false;
                monitor.base_corners.clear();
            }
            self.refresh_corner_pixmap(window)?;
        }
        if self.bounding_shapes.contains_key(&window) {
            self.reapply_bounding_shape(window)?;
        }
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

    fn forget_window(&mut self, window: Window) -> Result<(), String> {
        self.clear_corner_monitor(window)?;
        self.windows.remove(&window);
        self.clients.remove(&window);
        self.input_shapes.remove(&window);
        self.bounding_shapes.remove(&window);
        self.clear_window_state(window);
        Ok(())
    }

    fn handle_bounds_line<'a>(
        &mut self,
        line: &str,
        mut parts: impl Iterator<Item = &'a str>,
    ) -> Result<(), String> {
        let Some(window) = parts.next().and_then(parse_control_u32) else {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        };
        let tokens: Vec<&str> = parts.collect();
        if tokens == ["clear"] {
            return self.clear_bounding_shape(window);
        }
        if tokens.len() != 9 {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        }
        let parse_i32 = |value: &str| value.parse::<i32>().ok();
        let parse_radius = |value: &str| {
            value
                .parse::<u16>()
                .ok()
                .filter(|radius| *radius <= MAX_SHAPE_RADIUS)
        };
        let (Some(x), Some(y), Some(width), Some(height)) = (
            parse_i32(tokens[0]),
            parse_i32(tokens[1]),
            parse_i32(tokens[2]),
            parse_i32(tokens[3]),
        ) else {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        };
        let (Some(tl), Some(tr), Some(br), Some(bl)) = (
            parse_radius(tokens[4]),
            parse_radius(tokens[5]),
            parse_radius(tokens[6]),
            parse_radius(tokens[7]),
        ) else {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        };
        let Some(style) = corner_shape::CornerStyle::parse(tokens[8]) else {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        };
        if width <= 0 || height <= 0 || width > i16::MAX as i32 || height > i16::MAX as i32 {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        }
        self.set_bounding_shape(
            window,
            Some(corner_shape::ShapeSpec {
                x,
                y,
                width,
                height,
                radii: [tl, tr, br, bl],
                style,
            }),
        )
    }

    fn handle_decor_line<'a>(
        &mut self,
        line: &str,
        mut parts: impl Iterator<Item = &'a str>,
    ) -> Result<(), String> {
        let Some(window) = parts.next().and_then(parse_control_u32) else {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        };
        let tokens: Vec<&str> = parts.collect();
        if tokens == ["clear"] {
            self.clear_corner_monitor(window)?;
            if self.bounding_shapes.contains_key(&window) {
                self.reapply_bounding_shape(window)?;
            }
            return Ok(());
        }
        let Some(request) = parse_decor_request(window, &tokens) else {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        };
        self.render_decor(&request);
        Ok(())
    }

    fn corner_extensions_supported(&mut self) -> bool {
        if let Some(supported) = self.corner_extensions_available {
            return supported;
        }
        let composite_supported = match composite::query_version(&self.conn, 0, 4) {
            Ok(cookie) => cookie.reply().is_ok(),
            Err(_) => false,
        };
        let damage_supported = match damage::query_version(&self.conn, 1, 1) {
            Ok(cookie) => cookie.reply().is_ok(),
            Err(_) => false,
        };
        let supported = composite_supported && damage_supported;
        self.corner_extensions_available = Some(supported);
        if !supported {
            debugln!("[decor] XComposite/XDamage unavailable; using client shape fallback");
        }
        supported
    }

    fn ensure_corner_monitor(&mut self, request: &decor::DecorRequest) -> bool {
        if request.radii.iter().all(|radius| *radius <= 0.0) || !self.corner_extensions_supported()
        {
            return false;
        }
        if let Some(monitor) = self.corner_monitors.get_mut(&request.xid) {
            monitor.request = request.clone();
            return self
                .refresh_corner_pixmap(request.xid)
                .unwrap_or_else(|error| {
                    debugln!(
                        "[decor] corner pixmap refresh failed 0x{:x}: {error}",
                        request.xid
                    );
                    false
                });
        }

        let (width, height, _) = match self.window_geometry_depth(request.xid) {
            Ok(Some(geometry)) => geometry,
            Ok(None) => return false,
            Err(error) => {
                debugln!(
                    "[decor] corner geometry lookup failed 0x{:x}: {error}",
                    request.xid
                );
                return false;
            }
        };
        let visual_cookie = match self.conn.get_window_attributes(request.xid) {
            Ok(cookie) => cookie,
            Err(error) => {
                debugln!(
                    "[decor] corner visual lookup failed 0x{:x}: {error}",
                    request.xid
                );
                return false;
            }
        };
        let visual = match visual_cookie.reply() {
            Ok(attributes) => attributes.visual,
            Err(error) => {
                debugln!(
                    "[decor] corner visual lookup failed 0x{:x}: {error}",
                    request.xid
                );
                return false;
            }
        };
        let pixmap = match self.conn.generate_id() {
            Ok(id) => id,
            Err(error) => {
                debugln!(
                    "[decor] corner pixmap id failed 0x{:x}: {error}",
                    request.xid
                );
                return false;
            }
        };
        let name_pixmap = match composite::name_window_pixmap(&self.conn, request.xid, pixmap) {
            Ok(cookie) => cookie.check(),
            Err(error) => Err(error.into()),
        };
        if let Err(error) = name_pixmap {
            debugln!(
                "[decor] XComposite pixmap unavailable 0x{:x}: {error}",
                request.xid
            );
            return false;
        }
        let damage_id = match self.conn.generate_id() {
            Ok(id) => id,
            Err(error) => {
                let _ = self.conn.free_pixmap(pixmap);
                debugln!(
                    "[decor] corner damage id failed 0x{:x}: {error}",
                    request.xid
                );
                return false;
            }
        };
        let create_damage = match damage::create(
            &self.conn,
            damage_id,
            request.xid,
            damage::ReportLevel::NON_EMPTY,
        ) {
            Ok(cookie) => cookie.check(),
            Err(error) => Err(error.into()),
        };
        if let Err(error) = create_damage {
            let _ = self.conn.free_pixmap(pixmap);
            debugln!("[decor] XDamage unavailable 0x{:x}: {error}", request.xid);
            return false;
        }
        self.corner_monitors.insert(
            request.xid,
            CornerMonitor {
                damage: damage_id,
                pixmap,
                pixmap_size: (width, height),
                visual,
                request: request.clone(),
                base_corners: Vec::new(),
                corner_content_ready: false,
                proxy_active: false,
            },
        );
        if let Err(error) = connector_flush(&self.conn) {
            debugln!(
                "[decor] corner monitor flush failed 0x{:x}: {error}",
                request.xid
            );
            let _ = self.clear_corner_monitor(request.xid);
            return false;
        }
        true
    }

    fn refresh_corner_pixmap(&mut self, window: Window) -> Result<bool, String> {
        let Some(monitor) = self.corner_monitors.get(&window) else {
            return Ok(false);
        };
        let Some((width, height, _)) = self.window_geometry_depth(window)? else {
            return Ok(false);
        };
        if monitor.pixmap_size == (width, height) {
            return Ok(true);
        }
        let old_pixmap = monitor.pixmap;
        let pixmap = self
            .conn
            .generate_id()
            .map_err(|error| format!("X11 corner pixmap ID 0x{window:x}: {error}"))?;
        composite::name_window_pixmap(&self.conn, window, pixmap)
            .map_err(|error| format!("X11 name corner pixmap 0x{window:x}: {error}"))?
            .check()
            .map_err(|error| format!("X11 name corner pixmap 0x{window:x}: {error}"))?;
        self.conn
            .free_pixmap(old_pixmap)
            .map_err(|error| format!("X11 free old corner pixmap 0x{window:x}: {error}"))?;
        if let Some(monitor) = self.corner_monitors.get_mut(&window) {
            monitor.pixmap = pixmap;
            monitor.pixmap_size = (width, height);
            monitor.corner_content_ready = false;
        }
        Ok(true)
    }

    fn clear_corner_monitor(&mut self, window: Window) -> Result<(), String> {
        let Some(monitor) = self.corner_monitors.remove(&window) else {
            self.dirty_corners.remove(&window);
            return Ok(());
        };
        self.dirty_corners.remove(&window);
        damage::destroy(&self.conn, monitor.damage)
            .map_err(|error| format!("X11 destroy corner damage 0x{window:x}: {error}"))?;
        self.conn
            .free_pixmap(monitor.pixmap)
            .map_err(|error| format!("X11 free corner pixmap 0x{window:x}: {error}"))?;
        connector_flush(&self.conn)
    }

    fn capture_client_corners(
        &mut self,
        request: &decor::DecorRequest,
    ) -> Result<Vec<(usize, decor::ClientPixels)>, String> {
        if !self.ensure_corner_monitor(request) {
            return Ok(Vec::new());
        }
        let Some(monitor) = self.corner_monitors.get(&request.xid) else {
            return Ok(Vec::new());
        };
        let pixmap = monitor.pixmap;
        let visual_id = monitor.visual;
        let (window_width, window_height) = monitor.pixmap_size;
        let spec = self
            .bounding_shapes
            .get(&request.xid)
            .map(|state| state.spec)
            .unwrap_or_else(|| {
                let sx = f64::from(window_width) / f64::from(request.window_size[0].max(1.0));
                let sy = f64::from(window_height) / f64::from(request.window_size[1].max(1.0));
                corner_shape::ShapeSpec {
                    x: 0,
                    y: 0,
                    width: i32::from(window_width),
                    height: i32::from(window_height),
                    radii: request.radii.map(|radius| {
                        (f64::from(radius) * sx.min(sy)).round().clamp(0.0, 255.0) as u16
                    }),
                    style: request.style,
                }
            });
        let max_x = i32::from(window_width);
        let max_y = i32::from(window_height);
        let mut queries = Vec::new();
        for corner in 0..4 {
            let radius = i32::from(spec.radii[corner])
                .min(spec.width.max(0) / 2)
                .min(spec.height.max(0) / 2);
            if radius <= 0 {
                continue;
            }
            let x = spec.x
                + if corner == 1 || corner == 2 {
                    spec.width - radius
                } else {
                    0
                };
            let y = spec.y
                + if corner == 2 || corner == 3 {
                    spec.height - radius
                } else {
                    0
                };
            if x < 0 || y < 0 || x + radius > max_x || y + radius > max_y {
                continue;
            }
            let cookie = self
                .conn
                .get_image(
                    ImageFormat::Z_PIXMAP,
                    pixmap,
                    x as i16,
                    y as i16,
                    radius as u16,
                    radius as u16,
                    u32::MAX,
                )
                .map_err(|error| format!("X11 get corner pixels 0x{:x}: {error}", request.xid))?;
            queries.push((corner, radius as u16, cookie));
        }

        let setup = self.conn.setup();
        let mut captured = Vec::with_capacity(queries.len());
        for (corner, radius, cookie) in queries {
            let reply = cookie
                .reply()
                .map_err(|error| format!("X11 corner image reply 0x{:x}: {error}", request.xid))?;
            let Some(format) = setup
                .pixmap_formats
                .iter()
                .find(|format| format.depth == reply.depth)
                .copied()
            else {
                return Err(format!("unsupported X11 image depth {}", reply.depth));
            };
            let masks = setup
                .roots
                .get(self.screen_num)
                .and_then(|screen| {
                    screen
                        .allowed_depths
                        .iter()
                        .flat_map(|depth| depth.visuals.iter())
                        .find(|visual| visual.visual_id == visual_id)
                })
                .map(|visual| [visual.red_mask, visual.green_mask, visual.blue_mask])
                .ok_or_else(|| format!("unknown X11 visual 0x{visual_id:x}"))?;
            let pixels = client_pixels::decode_z_pixmap(
                format,
                setup.image_byte_order,
                reply.depth,
                masks,
                radius,
                radius,
                &reply.data,
            )
            .ok_or_else(|| "unsupported X11 client pixel format".to_owned())?;
            captured.push((
                corner,
                decor::ClientPixels {
                    width: u32::from(radius),
                    height: u32::from(radius),
                    pixels,
                },
            ));
        }
        Ok(captured)
    }

    fn render_decor(&mut self, request: &decor::DecorRequest) {
        let Some(fd) = self.render_fd else {
            return;
        };
        if request.radii.iter().all(|radius| *radius <= 0.0)
            && self.corner_monitors.contains_key(&request.xid)
        {
            if let Err(error) = self.clear_corner_monitor(request.xid) {
                debugln!(
                    "[decor] corner monitor clear failed 0x{:x}: {error}",
                    request.xid
                );
            }
            if self.bounding_shapes.contains_key(&request.xid)
                && let Err(error) = self.reapply_bounding_shape(request.xid)
            {
                debugln!(
                    "[decor] bounding shape fallback failed 0x{:x}: {error}",
                    request.xid
                );
            }
        }
        if self.decor_renderer.is_none() {
            match decor::DecorRenderer::new() {
                Ok(renderer) => self.decor_renderer = Some(renderer),
                Err(error) => {
                    debugln!("[decor] GPU decoration unavailable: {error}");
                    self.send_decor_status(fd, request.xid);
                    return;
                }
            }
        }
        let texture = match self.decor_renderer.as_mut() {
            Some(renderer) => match renderer.render(request) {
                Ok(texture) => texture,
                Err(error) => {
                    debugln!("[decor] GPU decoration render failed: {error}");
                    self.send_decor_status(fd, request.xid);
                    return;
                }
            },
            None => return,
        };
        let base_corners = extract_base_corners(request, &texture);
        self.ensure_corner_monitor(request);
        if let Some(monitor) = self.corner_monitors.get_mut(&request.xid) {
            monitor.request = request.clone();
            monitor.base_corners = base_corners.clone();
        }
        let (display_texture, corner_frames) =
            match self.render_corner_frames(request, &base_corners, Some(&texture)) {
                Ok(result) => result,
                Err(error) => {
                    debugln!(
                        "[decor] EGL corner render failed 0x{:x}: {error}",
                        request.xid
                    );
                    (Some(texture.clone()), Vec::new())
                }
            };
        let expected_corners = request.radii.iter().filter(|radius| **radius > 0.0).count();
        let ready = expected_corners > 0 && corner_frames.len() == expected_corners;
        let was_ready = self
            .corner_monitors
            .get(&request.xid)
            .is_some_and(|monitor| monitor.corner_content_ready);
        if let Some(monitor) = self.corner_monitors.get_mut(&request.xid) {
            monitor.corner_content_ready = ready;
        }
        if was_ready != ready
            && self.bounding_shapes.contains_key(&request.xid)
            && let Err(error) = self.reapply_bounding_shape(request.xid)
        {
            debugln!(
                "[decor] bounding shape mode update failed 0x{:x}: {error}",
                request.xid
            );
        }
        let display_texture = display_texture.unwrap_or_else(|| texture.clone());
        if !self.send_decor_texture(fd, 0, request.xid, &display_texture, 0) {
            return;
        }
        if let Some(monitor) = self.corner_monitors.get_mut(&request.xid) {
            monitor.proxy_active = true;
        }
        for frame in &corner_frames {
            if !self.send_decor_texture(fd, frame.kind, request.xid, &frame.texture, 0) {
                return;
            }
        }
        let Some(titlebar) = request.titlebar.as_ref() else {
            return;
        };
        let titlebar_texture = match self.decor_renderer.as_mut() {
            Some(renderer) => match renderer.render_titlebar(request, titlebar) {
                Ok(texture) => texture,
                Err(error) => {
                    debugln!("[decor] GPU titlebar render failed: {error}");
                    self.send_decor_status(fd, request.xid);
                    return;
                }
            },
            None => return,
        };
        let mask = titlebar_texture.button_mask;
        let flags = u32::from(titlebar_texture.text_rendered)
            | (u32::from(mask != 0) << 1)
            | (u32::from(mask) << 2);
        self.send_decor_texture(fd, 1, request.xid, &titlebar_texture, flags);
    }

    fn render_corner_frames(
        &mut self,
        request: &decor::DecorRequest,
        base_corners: &[BaseCorner],
        base_texture: Option<&decor::DecorTexture>,
    ) -> Result<(Option<decor::DecorTexture>, Vec<CornerFrame>), String> {
        let sources = self.capture_client_corners(request)?;
        let expected = request.radii.iter().filter(|radius| **radius > 0.0).count();
        if expected == 0 || sources.len() != expected || base_corners.len() != expected {
            return Ok((base_texture.cloned(), Vec::new()));
        }

        let mut display_texture = base_texture.cloned();
        let mut frames = Vec::with_capacity(sources.len());
        for (corner, source) in sources {
            let Some(base_corner) = base_corners.iter().find(|base| base.corner == corner) else {
                return Ok((base_texture.cloned(), Vec::new()));
            };
            let radius =
                request.radii[corner].min(request.window_size[0].min(request.window_size[1]) * 0.5);
            let mut patch = self
                .decor_renderer
                .as_mut()
                .ok_or_else(|| "EGL renderer not initialized".to_owned())?
                .render_client_corner(request, corner, radius, &source)?;
            composite_corner_over_decoration(display_texture.as_mut(), base_corner, &mut patch);
            frames.push(CornerFrame {
                kind: 4 + corner as u16,
                texture: patch,
            });
        }
        Ok((display_texture, frames))
    }

    fn handle_damage_notify(&mut self, event: damage::NotifyEvent) -> Result<(), String> {
        let Some(monitor) = self.corner_monitors.get(&event.drawable) else {
            return Ok(());
        };
        if monitor.damage != event.damage {
            return Ok(());
        }
        let request = monitor.request.clone();
        damage::subtract(
            &self.conn,
            event.damage,
            xfixes::RegionEnum::NONE,
            xfixes::RegionEnum::NONE,
        )
        .map_err(|error| format!("X11 subtract damage 0x{:x}: {error}", event.drawable))?;
        if !damage_intersects_client_corner(
            event.area,
            self.bounding_shapes
                .get(&event.drawable)
                .map(|state| state.spec),
            &request,
        ) {
            return Ok(());
        }
        self.dirty_corners.insert(event.drawable);
        Ok(())
    }

    fn flush_corner_damage(&mut self) {
        let dirty = std::mem::take(&mut self.dirty_corners);
        let Some(fd) = self.render_fd else {
            return;
        };
        for window in dirty {
            if let Err(error) = self.refresh_corner_pixmap(window) {
                debugln!("[decor] corner pixmap refresh failed 0x{window:x}: {error}");
                continue;
            }
            let Some((request, base_corners, proxy_active)) = self
                .corner_monitors
                .get(&window)
                .map(|m| (m.request.clone(), m.base_corners.clone(), m.proxy_active))
            else {
                continue;
            };
            if !proxy_active {
                self.render_decor(&request);
                continue;
            }
            let frames = match self.render_corner_frames(&request, &base_corners, None) {
                Ok((_, frames)) => frames,
                Err(error) => {
                    debugln!("[decor] EGL corner update failed 0x{window:x}: {error}");
                    Vec::new()
                }
            };
            let expected = request.radii.iter().filter(|radius| **radius > 0.0).count();
            let ready = expected > 0 && frames.len() == expected;
            let was_ready = self
                .corner_monitors
                .get(&window)
                .is_some_and(|monitor| monitor.corner_content_ready);
            let proxy_active = self
                .corner_monitors
                .get(&window)
                .is_some_and(|monitor| monitor.proxy_active);
            if ready && (!was_ready || !proxy_active) {
                self.render_decor(&request);
                continue;
            }
            if let Some(monitor) = self.corner_monitors.get_mut(&window) {
                monitor.corner_content_ready = ready;
            }
            if was_ready != ready
                && self.bounding_shapes.contains_key(&window)
                && let Err(error) = self.reapply_bounding_shape(window)
            {
                debugln!("[decor] bounding shape mode update failed 0x{window:x}: {error}");
            }
            if !ready {
                if was_ready {
                    self.send_decor_status(fd, window);
                }
                continue;
            }
            for frame in &frames {
                if !self.send_decor_texture(fd, frame.kind, window, &frame.texture, 0) {
                    return;
                }
            }
            if let Some(monitor) = self.corner_monitors.get_mut(&window) {
                monitor.proxy_active = true;
            }
        }
    }

    fn send_decor_texture(
        &mut self,
        fd: i32,
        kind: u16,
        xid: u32,
        texture: &decor::DecorTexture,
        flags: u32,
    ) -> bool {
        self.send_decor_frame(
            fd,
            kind,
            xid,
            (texture.width, texture.height),
            flags,
            &texture.pixels,
        )
    }

    fn send_decor_status(&mut self, fd: i32, xid: u32) -> bool {
        if let Some(monitor) = self.corner_monitors.get_mut(&xid) {
            monitor.proxy_active = false;
        }
        self.send_decor_frame(fd, 2, xid, (0, 0), 0, &[])
    }

    fn send_decor_frame(
        &mut self,
        fd: i32,
        kind: u16,
        xid: u32,
        (width, height): (u32, u32),
        flags: u32,
        pixels: &[u8],
    ) -> bool {
        let frame = encode_decor_frame(kind, xid, (width, height), flags, pixels);
        if let Err(error) = write_all_fd(fd, &frame) {
            debugln!("[decor] render channel write failed: {error}");
            self.render_fd = None;
            self.render_failed = true;
            SHUTDOWN.store(true, Ordering::Relaxed);
            return false;
        }
        true
    }

    fn handle_control_line(&mut self, line: &str) -> Result<(), String> {
        if line.len() > MAX_CONTROL_LINE_BYTES {
            debugln!("[decor] x11 control: oversized line ignored");
            return Ok(());
        }
        let mut parts = line.split_whitespace();
        match parts.next() {
            Some("bounds") => return self.handle_bounds_line(line, parts),
            Some("decor") => return self.handle_decor_line(line, parts),
            Some("shape") => {}
            _ => {
                debugln!("[decor] x11 control: ignored {line}");
                return Ok(());
            }
        }
        let Some(window) = parts.next().and_then(parse_control_u32) else {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        };
        let Some(count) = parts
            .next()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|count| *count <= MAX_INPUT_SHAPE_RECTS)
        else {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        };
        let mut rects = Vec::with_capacity(count);
        for _ in 0..count {
            let values = (
                parts.next().and_then(parse_control_u32),
                parts.next().and_then(parse_control_u32),
                parts.next().and_then(parse_control_u32),
                parts.next().and_then(parse_control_u32),
            );
            let (Some(x), Some(y), Some(width), Some(height)) = values else {
                debugln!("[decor] x11 control: ignored {line}");
                return Ok(());
            };
            let (Ok(x), Ok(y), Ok(width), Ok(height)) = (
                i16::try_from(x),
                i16::try_from(y),
                u16::try_from(width),
                u16::try_from(height),
            ) else {
                debugln!("[decor] x11 control: ignored {line}");
                return Ok(());
            };
            if width > 0 && height > 0 {
                rects.push(Rectangle {
                    x,
                    y,
                    width,
                    height,
                });
            }
        }
        if parts.next().is_some() {
            debugln!("[decor] x11 control: ignored {line}");
            return Ok(());
        }
        self.set_input_exclusion(window, rects)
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
            Event::ShapeNotify(event) => {
                self.handle_shape_notify(event)?;
            }
            Event::DamageNotify(event) => {
                self.handle_damage_notify(event)?;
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
                    self.forget_window(event.window)?;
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
        let monitored: Vec<Window> = self.corner_monitors.keys().copied().collect();
        for window in monitored {
            if let Err(error) = self.clear_corner_monitor(window) {
                debugln!("[decor] x11 shutdown corner monitor 0x{window:x}: {error}");
            }
        }
        let mut shape_windows: BTreeSet<Window> = self.clients.clone();
        shape_windows.extend(self.input_shapes.keys().copied());
        shape_windows.extend(self.bounding_shapes.keys().copied());
        for window in shape_windows {
            let result = if let Some(state) = self.input_shapes.remove(&window) {
                apply_input_shape_backup(&self.conn, window, &state.original)
                    .and_then(|_| delete_input_shape_property(&self.conn, &self.atoms, window))
            } else {
                restore_input_shape_raw(&self.conn, &self.atoms, window)
            };
            if let Err(error) = result {
                debugln!("[decor] x11 shutdown input shape 0x{window:x}: {error}");
            }
            self.bounding_shapes.remove(&window);
            if let Err(error) = restore_bounding_shape_raw(&self.conn, &self.atoms, window) {
                debugln!("[decor] x11 shutdown bounding shape 0x{window:x}: {error}");
            }
        }
        self.input_shapes.clear();
        self.bounding_shapes.clear();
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

fn parse_decor_request(window: u32, tokens: &[&str]) -> Option<decor::DecorRequest> {
    if tokens.len() < 19 {
        return None;
    }
    let parse_f32 = |value: &str| value.parse::<f32>().ok().filter(|v| v.is_finite());
    let mut values = [0.0f32; 18];
    for (index, slot) in values.iter_mut().enumerate() {
        if index == 10 {
            continue;
        }
        *slot = parse_f32(token_from_index(tokens, index))?;
    }
    let style = corner_shape::CornerStyle::parse(tokens[10])?;
    let layer_count = match tokens[18].parse::<usize>() {
        Ok(count) if count <= 8 => count,
        _ => return None,
    };
    let base_len = 19 + layer_count * 8;
    let len = tokens.len();
    let has_buttons = len >= base_len + 24;
    let button_count = if has_buttons {
        let count = parse_control_u32(tokens[base_len + 23])? as usize;
        if count > decor::MAX_BUTTONS || len != base_len + 24 + count * 14 {
            return None;
        }
        count
    } else {
        0
    };
    let length_ok = len == base_len
        || len == base_len + 11
        || len == base_len + 23
        || (len == base_len + 22 && matches!(parse_control_u32(tokens[base_len + 11]), Some(0)))
        || has_buttons;
    if !length_ok
        || values[0] <= 0.0
        || values[1] <= 0.0
        || values[4] <= 0.0
        || values[5] <= 0.0
        || values[6..10].iter().any(|radius| *radius < 0.0)
        || values[11] <= 0.0
    {
        return None;
    }
    let mut layers = Vec::with_capacity(layer_count);
    for index in 0..layer_count {
        let base = 19 + index * 8;
        let mut parsed = [0.0f32; 8];
        for (offset, slot) in parsed.iter_mut().enumerate() {
            *slot = parse_f32(tokens[base + offset])?;
        }
        layers.push(decor::DecorLayer {
            shape: [parsed[0], parsed[1], parsed[2], parsed[3]],
            color: [parsed[4], parsed[5], parsed[6], parsed[7]],
        });
    }
    let titlebar = if len >= base_len + 11 {
        let visible = parse_control_u32(tokens[base_len]).unwrap_or(0) != 0;
        if visible {
            let mut parsed = [0.0f32; 10];
            for (offset, slot) in parsed.iter_mut().enumerate() {
                *slot = parse_f32(tokens[base_len + 1 + offset])?;
            }
            (parsed[0] > 0.0 && parsed[9] >= 0.0).then_some(decor::TitlebarSpec {
                height: parsed[0],
                fill: [parsed[1], parsed[2], parsed[3], parsed[4]],
                separator: [parsed[5], parsed[6], parsed[7], parsed[8]],
                separator_height: parsed[9],
            })
        } else {
            None
        }
    } else {
        None
    };
    let title_text = if len >= base_len + 22 && titlebar.is_some() {
        let text_visible = parse_control_u32(tokens[base_len + 11])?;
        let mut parsed = [0.0f32; 10];
        for (offset, slot) in parsed.iter_mut().enumerate() {
            *slot = parse_f32(tokens[base_len + 12 + offset])?;
        }
        if text_visible != 0 {
            if len < base_len + 23 {
                return None;
            }
            let title = parse_hex_title(tokens[base_len + 22])?;
            let [
                x,
                y,
                width,
                height,
                red,
                green,
                blue,
                alpha,
                font_size,
                font_weight,
            ] = parsed;
            (width > 0.0 && height > 0.0 && font_size > 0.0).then_some(decor::TitleTextSpec {
                x: x.clamp(0.0, decor::MAX_TITLE_RECT),
                y: y.clamp(0.0, decor::MAX_TITLE_RECT),
                width: width.min(decor::MAX_TITLE_RECT),
                height: height.min(decor::MAX_TITLE_RECT),
                color: [red, green, blue, alpha],
                font_size: font_size.clamp(decor::MIN_TITLE_FONT_SIZE, decor::MAX_TITLE_FONT_SIZE),
                font_weight: font_weight.round().clamp(0.0, 1000.0) as u16,
                title,
            })
        } else {
            None
        }
    } else {
        None
    };
    let mut buttons = Vec::with_capacity(button_count);
    if has_buttons && button_count > 0 {
        titlebar.as_ref()?;
        for index in 0..button_count {
            let base = base_len + 24 + index * 14;
            let glyph = parse_control_u32(tokens[base])?;
            let state = parse_control_u32(tokens[base + 1])?;
            if glyph > 4 || state > 2 {
                return None;
            }
            let mut parsed = [0.0f32; 12];
            for (offset, slot) in parsed.iter_mut().enumerate() {
                *slot = parse_f32(tokens[base + 2 + offset])?;
            }
            let [
                x,
                y,
                width,
                height,
                circle_r,
                circle_g,
                circle_b,
                circle_a,
                glyph_r,
                glyph_g,
                glyph_b,
                glyph_a,
            ] = parsed;
            if width <= 0.0 || height <= 0.0 {
                return None;
            }
            let clamp = |value: f32| value.clamp(0.0, 1.0);
            buttons.push(decor::ButtonSpec {
                glyph: glyph as u8,
                state: state as u8,
                x: x.clamp(-decor::MAX_TITLE_RECT, decor::MAX_TITLE_RECT),
                y: y.clamp(-decor::MAX_TITLE_RECT, decor::MAX_TITLE_RECT),
                width: width.min(decor::MAX_TITLE_RECT),
                height: height.min(decor::MAX_TITLE_RECT),
                circle: [
                    clamp(circle_r),
                    clamp(circle_g),
                    clamp(circle_b),
                    clamp(circle_a),
                ],
                glyph_color: [
                    clamp(glyph_r),
                    clamp(glyph_g),
                    clamp(glyph_b),
                    clamp(glyph_a),
                ],
            });
        }
    }
    Some(decor::DecorRequest {
        xid: window,
        actor_size: [values[0], values[1]],
        window_offset: [values[2], values[3]],
        window_size: [values[4], values[5]],
        radii: [values[6], values[7], values[8], values[9]],
        style,
        texel_scale: values[11],
        outline_color: [values[12], values[13], values[14], values[15]],
        outline_width: values[16],
        shadow_opacity: values[17],
        layers,
        titlebar,
        title_text,
        buttons,
    })
}

fn parse_hex_title(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    if bytes.len() > decor::MAX_TITLE_BYTES * 2 || !bytes.len().is_multiple_of(2) {
        return None;
    }
    let (pairs, remainder) = bytes.as_chunks::<2>();
    if !remainder.is_empty() {
        return None;
    }
    let mut decoded = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let high = (pair[0] as char).to_digit(16)?;
        let low = (pair[1] as char).to_digit(16)?;
        decoded.push((high * 16 + low) as u8);
    }
    String::from_utf8(decoded).ok()
}

fn parse_control_u32(value: &str) -> Option<u32> {
    if let Some(hex) = value.strip_prefix("0x") {
        u32::from_str_radix(hex, 16).ok()
    } else {
        value.parse::<u32>().ok()
    }
}

fn corner_patch_geometry(request: &decor::DecorRequest, corner: usize) -> Option<(u32, u32, u32)> {
    let scale = request.texel_scale.max(0.5);
    let radius =
        request.radii[corner].min(request.window_size[0].min(request.window_size[1]) * 0.5);
    if radius <= 0.0 {
        return None;
    }
    let extent = (radius * scale).ceil().max(1.0) as u32;
    let right = corner == 1 || corner == 2;
    let bottom = corner == 2 || corner == 3;
    let x = ((request.window_offset[0]
        + if right {
            request.window_size[0] - radius
        } else {
            0.0
        })
        * scale)
        .round()
        .max(0.0) as u32;
    let y = ((request.window_offset[1]
        + if bottom {
            request.window_size[1] - radius
        } else {
            0.0
        })
        * scale)
        .round()
        .max(0.0) as u32;
    Some((x, y, extent))
}

fn damage_intersects_client_corner(
    area: Rectangle,
    spec: Option<corner_shape::ShapeSpec>,
    request: &decor::DecorRequest,
) -> bool {
    let (left, top, width, height, radii) = if let Some(spec) = spec {
        (
            spec.x,
            spec.y,
            spec.width,
            spec.height,
            spec.radii.map(i32::from),
        )
    } else {
        (
            0,
            0,
            request.window_size[0].round() as i32,
            request.window_size[1].round() as i32,
            request.radii.map(|radius| radius.ceil() as i32),
        )
    };
    let area_left = i32::from(area.x);
    let area_top = i32::from(area.y);
    let area_right = area_left.saturating_add(i32::from(area.width));
    let area_bottom = area_top.saturating_add(i32::from(area.height));
    for (corner, radius) in radii.into_iter().enumerate() {
        if radius <= 0 {
            continue;
        }
        let x = left
            + if corner == 1 || corner == 2 {
                width - radius
            } else {
                0
            };
        let y = top
            + if corner == 2 || corner == 3 {
                height - radius
            } else {
                0
            };
        if area_left < x + radius && x < area_right && area_top < y + radius && y < area_bottom {
            return true;
        }
    }
    false
}

fn extract_base_corners(
    request: &decor::DecorRequest,
    base: &decor::DecorTexture,
) -> Vec<BaseCorner> {
    let mut corners = Vec::with_capacity(4);
    for corner in 0..4 {
        let Some((x, y, extent)) = corner_patch_geometry(request, corner) else {
            continue;
        };
        if x + extent > base.width || y + extent > base.height {
            continue;
        }
        let mut pixels = vec![0; (extent * extent * 4) as usize];
        for row in 0..extent {
            let source = (((y + row) * base.width + x) * 4) as usize;
            let target = (row * extent * 4) as usize;
            let bytes = (extent * 4) as usize;
            pixels[target..target + bytes].copy_from_slice(&base.pixels[source..source + bytes]);
        }
        corners.push(BaseCorner {
            corner,
            x,
            y,
            pixels: decor::ClientPixels {
                width: extent,
                height: extent,
                pixels,
            },
        });
    }
    corners
}

fn composite_corner_over_decoration(
    mut display: Option<&mut decor::DecorTexture>,
    base: &BaseCorner,
    patch: &mut decor::DecorTexture,
) {
    for py in 0..patch.height {
        for px in 0..patch.width {
            let patch_index = ((py * patch.width + px) * 4) as usize;
            let base_index = ((py * base.pixels.width + px) * 4) as usize;
            let base_alpha = f32::from(base.pixels.pixels[base_index + 3]) / 255.0;
            let remaining = 1.0 - base_alpha;
            for channel in 0..3 {
                patch.pixels[patch_index + channel] =
                    (f32::from(base.pixels.pixels[base_index + channel])
                        + f32::from(patch.pixels[patch_index + channel]) * remaining)
                        .round()
                        .clamp(0.0, 255.0) as u8;
            }
            patch.pixels[patch_index + 3] = (f32::from(base.pixels.pixels[base_index + 3])
                + f32::from(patch.pixels[patch_index + 3]) * remaining)
                .round()
                .clamp(0.0, 255.0) as u8;
            if let Some(display) = display.as_deref_mut() {
                let target_x = base.x + px;
                let target_y = base.y + py;
                if target_x < display.width && target_y < display.height {
                    let display_index = ((target_y * display.width + target_x) * 4) as usize;
                    display.pixels[display_index..display_index + 4].fill(0);
                }
            }
        }
    }
}

fn token_from_index<'a>(tokens: &'a [&'a str], index: usize) -> &'a str {
    tokens.get(index).copied().unwrap_or("")
}

fn encode_decor_frame(
    kind: u16,
    xid: u32,
    (width, height): (u32, u32),
    flags: u32,
    pixels: &[u8],
) -> Vec<u8> {
    let mut frame = Vec::with_capacity(24 + pixels.len());
    frame.extend_from_slice(RENDER_MAGIC);
    frame.extend_from_slice(&RENDER_VERSION.to_le_bytes());
    frame.extend_from_slice(&kind.to_le_bytes());
    frame.extend_from_slice(&xid.to_le_bytes());
    frame.extend_from_slice(&width.to_le_bytes());
    frame.extend_from_slice(&height.to_le_bytes());
    frame.extend_from_slice(&flags.to_le_bytes());
    frame.extend_from_slice(pixels);
    frame
}

fn write_all_fd(fd: i32, bytes: &[u8]) -> Result<(), String> {
    write_all_fd_timeout(fd, bytes, RENDER_WRITE_TIMEOUT)
}

fn write_all_fd_timeout(fd: i32, mut bytes: &[u8], timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    while !bytes.is_empty() {
        if Instant::now() >= deadline {
            return Err("render channel write timed out".into());
        }
        match uapi::write(fd, bytes) {
            Ok(0) => return Err("connection closed".into()),
            Ok(written) => bytes = &bytes[written..],
            Err(error) if error == uapi::Errno(uapi::c::EINTR) => continue,
            Err(error)
                if error == uapi::Errno(uapi::c::EAGAIN)
                    || error == uapi::Errno(uapi::c::EWOULDBLOCK) =>
            {
                let now = Instant::now();
                if now >= deadline {
                    return Err("render channel write timed out".into());
                }
                let remaining = deadline.saturating_duration_since(now);
                let timeout_ms = remaining.as_millis().clamp(1, i32::MAX as u128) as i32;
                let mut pollfd = uapi::c::pollfd {
                    fd,
                    events: uapi::c::POLLOUT,
                    revents: 0,
                };
                match uapi::poll(std::slice::from_mut(&mut pollfd), timeout_ms) {
                    Ok(0) => {
                        if Instant::now() >= deadline {
                            return Err("render channel write timed out".into());
                        }
                        continue;
                    }
                    Ok(_) => {
                        let revents = pollfd.revents;
                        if revents & (uapi::c::POLLERR | uapi::c::POLLHUP | uapi::c::POLLNVAL) != 0
                        {
                            return Err(format!("render channel poll error: 0x{revents:x}"));
                        }
                        if revents & uapi::c::POLLOUT == 0 {
                            return Err(format!("render channel poll revents: 0x{revents:x}"));
                        }
                        continue;
                    }
                    Err(error) if error == uapi::Errno(uapi::c::EINTR) => {
                        if Instant::now() >= deadline {
                            return Err("render channel write timed out".into());
                        }
                        continue;
                    }
                    Err(error) => return Err(format!("poll render channel: {error}")),
                }
            }
            Err(error) => return Err(format!("{error}")),
        }
    }
    Ok(())
}

fn restore_window(conn: &RustConnection, atoms: &Atoms, window: Window) -> Result<(), String> {
    restore_input_shape_raw(conn, atoms, window)?;
    restore_bounding_shape_raw(conn, atoms, window)?;
    restore_opaque_region_raw(conn, atoms, window)?;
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
    helper.render_fd = env::var(RENDER_FD_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<i32>().ok())
        .filter(|fd| *fd > 2);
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
        helper.flush_corner_damage();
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
                        if control_buffer.len() > MAX_CONTROL_LINE_BYTES {
                            debugln!("[decor] x11 control: oversized line discarded");
                            control_buffer.clear();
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
    if helper.render_failed {
        return Err("render channel closed".into());
    }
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

    fn same_input_shape_backup(left: &InputShapeBackup, right: &InputShapeBackup) -> bool {
        match (left, right) {
            (InputShapeBackup::Default, InputShapeBackup::Default) => true,
            (InputShapeBackup::Rects(left), InputShapeBackup::Rects(right)) => {
                left.len() == right.len()
                    && left.iter().zip(right).all(|(left, right)| {
                        left.x == right.x
                            && left.y == right.y
                            && left.width == right.width
                            && left.height == right.height
                    })
            }
            _ => false,
        }
    }

    #[test]
    fn input_shape_backup_round_trips_and_rejects_invalid_words() {
        let cardinal: Atom = AtomEnum::CARDINAL.into();
        let default = InputShapeBackup::Default;
        let reply = property_reply(
            cardinal,
            32,
            words_bytes(&encode_input_shape_backup(&default)),
        );
        let parsed = parse_input_shape_backup(Some(&reply)).unwrap();
        assert!(same_input_shape_backup(&parsed, &default));

        let custom = InputShapeBackup::Rects(vec![
            Rectangle {
                x: 0,
                y: 0,
                width: 200,
                height: 200,
            },
            Rectangle {
                x: -2,
                y: 5,
                width: 10,
                height: 20,
            },
        ]);
        let reply = property_reply(
            cardinal,
            32,
            words_bytes(&encode_input_shape_backup(&custom)),
        );
        let parsed = parse_input_shape_backup(Some(&reply)).unwrap();
        assert!(same_input_shape_backup(&parsed, &custom));

        let legacy = property_reply(cardinal, 32, words_bytes(&[INPUT_SHAPE_MAGIC, 3]));
        assert!(matches!(
            parse_input_shape_backup(Some(&legacy)),
            Some(InputShapeBackup::Default)
        ));

        assert!(
            parse_input_shape_backup(Some(&property_reply(
                Atom::from(322u32),
                32,
                words_bytes(&encode_input_shape_backup(&default)),
            )))
            .is_none()
        );
        assert!(parse_input_shape_backup(None).is_none());
        assert!(parse_input_shape_backup(Some(&property_reply(cardinal, 8, vec![0; 8]))).is_none());
        for words in [
            vec![0],
            vec![INPUT_SHAPE_MAGIC, 2],
            vec![INPUT_SHAPE_MAGIC, INPUT_SHAPE_VERSION],
            vec![INPUT_SHAPE_MAGIC, INPUT_SHAPE_VERSION, 2, 0],
            vec![INPUT_SHAPE_MAGIC, INPUT_SHAPE_VERSION, 0, 1],
            vec![
                INPUT_SHAPE_MAGIC,
                INPUT_SHAPE_VERSION,
                INPUT_SHAPE_KIND_RECTS,
                1,
                0,
                0,
                10,
            ],
        ] {
            let reply = property_reply(cardinal, 32, words_bytes(&words));
            assert!(parse_input_shape_backup(Some(&reply)).is_none());
        }
    }

    #[test]
    fn input_shape_rects_clip_to_window_bounds() {
        let rect = Rectangle {
            x: -5,
            y: 10,
            width: 30,
            height: 40,
        };
        let clipped = clip_input_shape_rect(rect, 20, 30).unwrap();
        assert_eq!(
            (clipped.x, clipped.y, clipped.width, clipped.height),
            (0, 10, 20, 20)
        );
        let outside = Rectangle {
            x: 20,
            y: 30,
            width: 10,
            height: 10,
        };
        assert!(clip_input_shape_rect(outside, 20, 30).is_none());
    }

    #[test]
    fn bounding_and_opaque_backups_round_trip() {
        let cardinal: Atom = AtomEnum::CARDINAL.into();
        let rects = vec![
            Rectangle {
                x: 20,
                y: 20,
                width: 200,
                height: 160,
            },
            Rectangle {
                x: -4,
                y: 7,
                width: 10,
                height: 12,
            },
        ];
        let words = encode_rect_backup(BOUNDING_SHAPE_MAGIC, BOUNDING_SHAPE_VERSION, &rects);
        let reply = property_reply(cardinal, 32, words_bytes(&words));
        let parsed =
            parse_rect_backup(Some(&reply), BOUNDING_SHAPE_MAGIC, BOUNDING_SHAPE_VERSION).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            (parsed[0].x, parsed[0].y, parsed[0].width, parsed[0].height),
            (20, 20, 200, 160)
        );
        assert_eq!(
            (parsed[1].x, parsed[1].y, parsed[1].width, parsed[1].height),
            (-4, 7, 10, 12)
        );
        let default_reply = property_reply(
            cardinal,
            32,
            words_bytes(&encode_rect_backup(
                BOUNDING_SHAPE_MAGIC,
                BOUNDING_SHAPE_VERSION,
                &[],
            )),
        );
        assert!(
            parse_rect_backup(
                Some(&default_reply),
                BOUNDING_SHAPE_MAGIC,
                BOUNDING_SHAPE_VERSION
            )
            .unwrap()
            .is_empty()
        );
        assert!(
            parse_rect_backup(
                Some(&reply),
                BOUNDING_SHAPE_MAGIC,
                BOUNDING_SHAPE_VERSION + 1
            )
            .is_none()
        );

        let absent_words = [
            OPAQUE_REGION_MAGIC,
            OPAQUE_REGION_VERSION,
            OPAQUE_REGION_KIND_ABSENT,
            0,
        ];
        let absent_reply = property_reply(cardinal, 32, words_bytes(&absent_words));
        assert!(matches!(
            parse_opaque_region_backup(Some(&absent_reply)),
            Some(OpaqueRegionBackup::Absent)
        ));
        let rect_words = [
            OPAQUE_REGION_MAGIC,
            OPAQUE_REGION_VERSION,
            OPAQUE_REGION_KIND_RECTS,
            1,
            10,
            10,
            50,
            50,
        ];
        let rect_reply = property_reply(cardinal, 32, words_bytes(&rect_words));
        match parse_opaque_region_backup(Some(&rect_reply)).unwrap() {
            OpaqueRegionBackup::Rects(rects) => {
                assert_eq!(rects.len(), 1);
                assert_eq!(
                    (rects[0].x, rects[0].y, rects[0].width, rects[0].height),
                    (10, 10, 50, 50)
                );
            }
            _ => panic!("expected rect opaque backup"),
        }
    }

    fn decor_base_tokens() -> Vec<&'static str> {
        vec![
            "100", "50", "0", "0", "100", "50", "4", "4", "4", "4", "round", "1", "0", "0", "0",
            "1", "1", "1", "0",
        ]
    }

    fn decor_titlebar_tokens(visible: &'static str) -> Vec<&'static str> {
        vec![visible, "20", "1", "1", "1", "1", "0", "0", "0", "1", "1"]
    }

    #[test]
    fn decor_request_parser_accepts_legacy_background_and_text_lengths() {
        let base = decor_base_tokens();
        let legacy = parse_decor_request(1, &base).expect("legacy request");
        assert!(legacy.titlebar.is_none());
        assert!(legacy.title_text.is_none());

        let mut background = base.clone();
        background.extend(decor_titlebar_tokens("1"));
        let parsed = parse_decor_request(2, &background).expect("background request");
        assert!(parsed.titlebar.is_some());
        assert!(parsed.title_text.is_none());

        let mut hidden = background.clone();
        hidden.extend(["0", "4", "2", "80", "16", "0", "0", "0", "1", "13", "600"]);
        assert_eq!(hidden.len(), 19 + 11 + 11);
        let parsed = parse_decor_request(3, &hidden).expect("hidden text request");
        assert!(parsed.title_text.is_none());

        let mut visible = background;
        visible.extend([
            "1",
            "4",
            "2",
            "80",
            "16",
            "0.1",
            "0.2",
            "0.3",
            "1",
            "14",
            "700",
            "48656c6c6f",
        ]);
        assert_eq!(visible.len(), 19 + 11 + 12);
        let parsed = parse_decor_request(4, &visible).expect("visible text request");
        let text = parsed.title_text.expect("title text spec");
        assert_eq!(text.title, "Hello");
        assert_eq!(text.font_weight, 700);
        assert_eq!(
            [text.x, text.y, text.width, text.height],
            [4.0, 2.0, 80.0, 16.0]
        );
    }

    #[test]
    fn decor_request_parser_accepts_button_tokens() {
        let mut tokens = decor_base_tokens();
        tokens.extend(decor_titlebar_tokens("1"));
        tokens.extend([
            "0", "4", "2", "80", "16", "0", "0", "0", "1", "13", "600", "00", "2",
        ]);
        tokens.extend([
            "1", "0", "-4", "2", "20", "20", "0", "0", "0", "0.1", "0", "0", "0", "1",
        ]);
        tokens.extend([
            "4", "2", "80", "2", "20", "20", "0.2", "0.3", "0.4", "0.8", "1", "1", "1", "1",
        ]);
        assert_eq!(tokens.len(), 19 + 11 + 12 + 1 + 2 * 14);
        let parsed = parse_decor_request(8, &tokens).expect("button request");
        assert!(parsed.title_text.is_none());
        assert_eq!(parsed.buttons.len(), 2);
        assert_eq!(parsed.buttons[0].glyph, 1);
        assert_eq!(parsed.buttons[0].state, 0);
        assert_eq!(
            [
                parsed.buttons[0].x,
                parsed.buttons[0].y,
                parsed.buttons[0].width,
                parsed.buttons[0].height
            ],
            [-4.0, 2.0, 20.0, 20.0]
        );
        assert_eq!(parsed.buttons[0].circle, [0.0, 0.0, 0.0, 0.1]);
        assert_eq!(parsed.buttons[1].glyph, 4);
        assert_eq!(parsed.buttons[1].state, 2);
        assert_eq!(parsed.buttons[1].glyph_color, [1.0, 1.0, 1.0, 1.0]);
    }

    #[test]
    fn decor_request_parser_rejects_malformed_button_tokens() {
        let mut base = decor_base_tokens();
        base.extend(decor_titlebar_tokens("1"));
        base.extend([
            "0", "4", "2", "80", "16", "0", "0", "0", "1", "13", "600", "00",
        ]);
        let button = [
            "4", "0", "4", "2", "20", "20", "0", "0", "0", "0.1", "1", "1", "1", "1",
        ];

        let mut too_many = base.clone();
        too_many.push("4");
        assert!(parse_decor_request(1, &too_many).is_none());

        let mut short = base.clone();
        short.push("1");
        short.extend(&button[..13]);
        assert!(parse_decor_request(1, &short).is_none());

        let mut bad_glyph = base.clone();
        bad_glyph.push("1");
        bad_glyph.extend(button);
        bad_glyph[base.len() + 1] = "5";
        assert!(parse_decor_request(1, &bad_glyph).is_none());

        let mut bad_state = base.clone();
        bad_state.push("1");
        bad_state.extend(button);
        bad_state[base.len() + 2] = "3";
        assert!(parse_decor_request(1, &bad_state).is_none());

        let mut bad_number = base.clone();
        bad_number.push("1");
        bad_number.extend(button);
        bad_number[base.len() + 3] = "x";
        assert!(parse_decor_request(1, &bad_number).is_none());

        let mut zero_width = base.clone();
        zero_width.push("1");
        zero_width.extend(button);
        zero_width[base.len() + 5] = "0";
        assert!(parse_decor_request(1, &zero_width).is_none());

        let mut hidden_titlebar = decor_base_tokens();
        hidden_titlebar.extend(decor_titlebar_tokens("0"));
        hidden_titlebar.extend([
            "0", "4", "2", "80", "16", "0", "0", "0", "1", "13", "600", "00",
        ]);
        hidden_titlebar.push("1");
        hidden_titlebar.extend(button);
        assert!(parse_decor_request(1, &hidden_titlebar).is_none());
    }

    #[test]
    fn encode_decor_status_frame_has_zero_dimensions_and_no_pixels() {
        let frame = encode_decor_frame(2, 0x1234_5678, (0, 0), 0, &[]);
        assert_eq!(frame.len(), 24);
        assert_eq!(&frame[..4], b"WTRD");
        assert_eq!(u16::from_le_bytes([frame[4], frame[5]]), 2);
        assert_eq!(u16::from_le_bytes([frame[6], frame[7]]), 2);
        assert_eq!(
            u32::from_le_bytes([frame[8], frame[9], frame[10], frame[11]]),
            0x1234_5678
        );
        assert_eq!(
            u32::from_le_bytes([frame[12], frame[13], frame[14], frame[15]]),
            0
        );
        assert_eq!(
            u32::from_le_bytes([frame[16], frame[17], frame[18], frame[19]]),
            0
        );
        assert_eq!(
            u32::from_le_bytes([frame[20], frame[21], frame[22], frame[23]]),
            0
        );
    }

    #[test]
    fn write_all_fd_times_out_when_pipe_is_not_draining() {
        use std::{
            io::Read,
            os::{fd::AsRawFd, unix::net::UnixStream},
        };

        let (writer, mut reader) = UnixStream::pair().expect("socketpair");
        writer.set_nonblocking(true).expect("nonblocking writer");
        write_all_fd_timeout(writer.as_raw_fd(), b"abc", Duration::from_millis(200))
            .expect("small write succeeds");
        let mut received = [0u8; 3];
        reader
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        reader.read_exact(&mut received).expect("read small write");
        assert_eq!(&received, b"abc");

        let chunk = [0u8; 65536];
        let mut filled = false;
        for _ in 0..1024 {
            match uapi::write(writer.as_raw_fd(), &chunk) {
                Ok(_) => {}
                Err(error) if error == uapi::Errno(uapi::c::EAGAIN) => {
                    filled = true;
                    break;
                }
                Err(error) => panic!("fill socket failed: {error}"),
            }
        }
        assert!(filled, "socket buffer should fill");

        let started = Instant::now();
        let error = write_all_fd_timeout(writer.as_raw_fd(), b"x", Duration::from_millis(50))
            .expect_err("full socket must time out");
        assert!(error.contains("timed out"), "unexpected error: {error}");
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn decor_request_parser_rejects_malformed_text_tokens() {
        let base = decor_base_tokens();
        let mut background = base;
        background.extend(decor_titlebar_tokens("1"));

        let mut bad_visible = background.clone();
        bad_visible.extend([
            "not-a-number",
            "4",
            "2",
            "80",
            "16",
            "0",
            "0",
            "0",
            "1",
            "13",
            "600",
        ]);
        assert!(parse_decor_request(1, &bad_visible).is_none());

        let mut bad_hex = background.clone();
        bad_hex.extend([
            "1", "4", "2", "80", "16", "0", "0", "0", "1", "13", "600", "4zz",
        ]);
        assert!(parse_decor_request(1, &bad_hex).is_none());

        let mut missing_hex = background.clone();
        missing_hex.extend(["1", "4", "2", "80", "16", "0", "0", "0", "1", "13", "600"]);
        assert!(parse_decor_request(1, &missing_hex).is_none());

        let mut bad_hidden = background;
        bad_hidden.extend(["x", "4", "2", "80", "16", "0", "0", "0", "1", "13", "600"]);
        assert!(parse_decor_request(1, &bad_hidden).is_none());

        assert!(parse_hex_title("0").is_none());
        assert!(parse_hex_title("zz").is_none());
        assert!(parse_hex_title(&"41".repeat(decor::MAX_TITLE_BYTES + 1)).is_none());
        assert_eq!(parse_hex_title("48656c6c6f").as_deref(), Some("Hello"));
    }
}
