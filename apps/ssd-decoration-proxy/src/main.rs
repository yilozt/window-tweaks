//! Probe which Wayland clients actually enter server-side-decoration mode,
//! and tag the ones that do so the shell extension can trust the result.
//!
//! This proxy sits between a client and Mutter and:
//!
//! 1. announces the two decoration protocols Mutter does not implement:
//!    `zxdg_decoration_manager_v1` and the legacy KDE
//!    `org_kde_kwin_server_decoration_manager`;
//! 2. logs, per toplevel, the app-id, title, decoration requests and the
//!    `xdg_surface.set_window_geometry` rectangle;
//! 3. sets `xdg_toplevel_tag` on the forwarded toplevels:
//!      - `ssd-frame:ssd`   the client is (or was told to be) SSD
//!      - `ssd-frame:csd`   the client keeps client-side decorations
//!      - `ssd-frame:none`  no decoration protocol / frameless
//!
//! The decision follows `SSD_DECORATION_POLICY`:
//!
//! - `gtk-default` (default): the KDE manager advertises `default_mode=SERVER`.
//!   A KDE-only client may rely on that default without creating a
//!   per-surface decoration object, so a zero-origin toplevel from such a
//!   client is tagged `ssd-frame:ssd`. A client that bound
//!   xdg-decoration but created no object for the toplevel asked for a
//!   frameless window and keeps `ssd-frame:none`.
//! - `explicit`: the KDE manager advertises `default_mode=CLIENT`, so GTK
//!   default-titlebar windows keep CSD. Only an explicit KDE `create` /
//!   `request_mode=SERVER` or `zxdg_toplevel_decoration_v1.set_mode(SERVER)`
//!   tags a toplevel as SSD; an unrequested toplevel is `ssd-frame:none`
//!   (or `ssd-frame:csd` when its window geometry shows a client shadow inset).
//!
//! Wine's Wayland driver binds neither decoration protocol but still paints
//! its own Win32 non-client frame (caption, border) inside the surface, so it
//! is a client-side decorated window. Its app_id is the PE executable name
//! (`*.exe`) and its toplevel geometry starts at the origin; such a toplevel
//! is tagged `ssd-frame:csd` so the Shell does not add a second titlebar.
//!
//! The extension reads the tag via `Meta.Window.get_tag()`.
//!
//! `--check --display NAME` connects to a listening proxy and waits for a
//! `wl_display.sync` round trip. A path check alone cannot tell a live proxy
//! from a socket left behind by a crashed one; the extension uses this probe
//! before it points new launches at the socket.
//!
//! Session mode (`--listen NAME`, or a socket inherited from systemd through
//! `LISTEN_FDS`) forwards to `SSD_DECORATION_UPSTREAM`, falling back to
//! `WAYLAND_DISPLAY`; the listen socket itself is refused as an upstream.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    env, fs,
    io::{Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{fs::MetadataExt, net::UnixStream, process::ExitStatusExt},
    },
    path::{Component, Path, PathBuf},
    process::exit,
    rc::Rc,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, SystemTime},
};

use uapi::{Errno, c, sockaddr_none_mut};
use wl_proxy::{
    baseline::Baseline,
    client::ClientHandler,
    global_mapper::GlobalMapper,
    object::{Object, ObjectCoreApi, ObjectRcUtils, ObjectUtils},
    protocols::{
        ObjectInterface,
        org_kde_kwin_server_decoration_v1::{
            org_kde_kwin_server_decoration::{
                OrgKdeKwinServerDecoration, OrgKdeKwinServerDecorationHandler,
                OrgKdeKwinServerDecorationMode,
            },
            org_kde_kwin_server_decoration_manager::{
                OrgKdeKwinServerDecorationManager, OrgKdeKwinServerDecorationManagerHandler,
                OrgKdeKwinServerDecorationManagerMode,
            },
        },
        wayland::{
            wl_display::{WlDisplay, WlDisplayHandler},
            wl_registry::{WlRegistry, WlRegistryHandler},
            wl_surface::WlSurface,
        },
        xdg_decoration_unstable_v1::{
            zxdg_decoration_manager_v1::{ZxdgDecorationManagerV1, ZxdgDecorationManagerV1Handler},
            zxdg_toplevel_decoration_v1::{
                ZxdgToplevelDecorationV1, ZxdgToplevelDecorationV1Handler,
                ZxdgToplevelDecorationV1Mode,
            },
        },
        xdg_shell::{
            xdg_surface::{XdgSurface, XdgSurfaceHandler},
            xdg_toplevel::{XdgToplevel, XdgToplevelHandler},
            xdg_wm_base::{XdgWmBase, XdgWmBaseHandler},
        },
        xdg_toplevel_tag_v1::xdg_toplevel_tag_manager_v1::XdgToplevelTagManagerV1,
    },
    simple::SimpleCommandExt,
    state::{Destructor, RemoteDestructor, State},
};

/// Detailed protocol logs are opt-in: writing them synchronously from every
/// client's dispatch thread can block all clients if the supervisor stops
/// draining stdout.
fn debug_logging() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        ["SSD_DECORATION_DEBUG", "WL_PROXY_DEBUG"]
            .iter()
            .any(|name| matches!(env::var_os(name), Some(value) if value == "1" || value == "true"))
    })
}

/// Writes a diagnostic line without panicking on a closed or broken pipe.
macro_rules! outln {
    ($($arg:tt)*) => {{
        let _ = writeln!(std::io::stdout().lock(), $($arg)*);
    }};
}

macro_rules! errln {
    ($($arg:tt)*) => {{
        let _ = writeln!(std::io::stderr().lock(), $($arg)*);
    }};
}

macro_rules! debugln {
    ($($arg:tt)*) => {{
        if debug_logging() {
            outln!($($arg)*);
        }
    }};
}

static NEXT_WIN: AtomicU64 = AtomicU64::new(1);

#[derive(Copy, Clone, Default, PartialEq, Eq)]
enum Decor {
    #[default]
    Unknown,
    Server,
    Client,
    None,
}

/// How the proxy answers the decoration protocols it synthesizes.
#[derive(Copy, Clone, Default, PartialEq, Eq)]
enum DecorationPolicy {
    /// Advertise KDE `default_mode=SERVER`; this is what GTK default-titlebar
    /// windows rely on to drop CSD without a per-surface request.
    #[default]
    GtkDefault,
    /// Advertise KDE `default_mode=CLIENT`. Only an explicit server-side
    /// request is tagged SSD; an unrequested toplevel stays CSD/frameless.
    Explicit,
}

impl DecorationPolicy {
    fn from_env() -> Self {
        match env::var("SSD_DECORATION_POLICY") {
            Ok(value) if value == "gtk-default" => Self::GtkDefault,
            Ok(value) if value == "explicit" => Self::Explicit,
            Ok(value) => {
                errln!(
                    "[decor] warning: unknown SSD_DECORATION_POLICY={value:?} \
                     (expected gtk-default or explicit); using gtk-default"
                );
                Self::GtkDefault
            }
            Err(env::VarError::NotPresent) => Self::GtkDefault,
            Err(env::VarError::NotUnicode(_)) => {
                errln!(
                    "[decor] warning: SSD_DECORATION_POLICY is not valid UTF-8; \
                     using gtk-default"
                );
                Self::GtkDefault
            }
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::GtkDefault => "gtk-default",
            Self::Explicit => "explicit",
        }
    }

    fn kde_default_mode(self) -> OrgKdeKwinServerDecorationManagerMode {
        match self {
            Self::GtkDefault => OrgKdeKwinServerDecorationManagerMode::SERVER,
            Self::Explicit => OrgKdeKwinServerDecorationManagerMode::CLIENT,
        }
    }

    /// Tag for a toplevel whose window geometry starts at `(0, 0)` and whose
    /// client created no per-surface decoration object.
    fn unrequested_origin_tag(self, kde_bound: bool, wine: bool) -> &'static str {
        match self {
            // GTK default-titlebar windows use the KDE default mode and never
            // create an object of their own.
            Self::GtkDefault if kde_bound => "ssd-frame:ssd",
            // Wine's Wayland driver does not implement xdg-decoration and
            // paints its own Win32 non-client frame, so it keeps CSD.
            Self::GtkDefault | Self::Explicit if wine => "ssd-frame:csd",
            Self::GtkDefault | Self::Explicit => "ssd-frame:none",
        }
    }
}

/// Wine's Wayland driver reports the PE executable name as the app_id, never
/// binds a decoration protocol, and draws its own Win32 titlebar and border
/// in the toplevel surface. Treating it as SSD would draw a second titlebar.
fn is_wine_app_id(app_id: Option<&str>) -> bool {
    app_id.is_some_and(|id| id.to_ascii_lowercase().ends_with(".exe"))
}

#[derive(Default)]
struct WinInfo {
    id: u64,
    is_toplevel: bool,
    app_id: Option<String>,
    title: Option<String>,
    geometry: Option<[i32; 4]>,
    /// Explicit decoration request from a decoration protocol object.
    decor: Decor,
    /// Decoration inferred from the first `set_window_geometry`, locked so a
    /// later geometry change cannot flip an established CSD window to SSD.
    inferred: Option<Decor>,
    toplevel: Option<Rc<XdgToplevel>>,
    tag: Option<String>,
}

/// What a tag decision was based on. Explicit and inferred decisions lock the
/// decoration; a provisional `none` (explicit policy, no geometry yet) can
/// still be replaced by an explicit request or a CSD inset.
#[derive(Copy, Clone)]
enum TagDecision {
    Explicit(&'static str),
    Inferred(&'static str),
    Provisional(&'static str),
}

impl TagDecision {
    fn tag(self) -> &'static str {
        match self {
            Self::Explicit(tag) | Self::Inferred(tag) | Self::Provisional(tag) => tag,
        }
    }
}

fn tag_for_decor(decor: Decor) -> Option<&'static str> {
    match decor {
        Decor::Unknown => None,
        Decor::Server => Some("ssd-frame:ssd"),
        Decor::Client => Some("ssd-frame:csd"),
        Decor::None => Some("ssd-frame:none"),
    }
}

fn decor_for_tag(tag: &str) -> Decor {
    match tag {
        "ssd-frame:ssd" => Decor::Server,
        "ssd-frame:csd" => Decor::Client,
        _ => Decor::None,
    }
}

impl WinInfo {
    fn ensure_id(&mut self) -> u64 {
        if self.id == 0 {
            self.id = NEXT_WIN.fetch_add(1, Ordering::Relaxed);
        }
        self.id
    }

    /// Record the app_id. A toplevel can report its geometry before its
    /// app_id, so drop a geometry-inferred decision and let the next tag pass
    /// re-evaluate; Wine's PE app_id upgrades a provisional frameless tag to
    /// CSD that way. Explicit protocol decisions stay locked.
    fn set_app_id(&mut self, app_id: &str) {
        self.app_id = Some(app_id.to_string());
        if self.decor == Decor::Unknown {
            self.inferred = None;
        }
    }

    fn summary(&self) -> String {
        let id = if self.id == 0 {
            "?".to_string()
        } else {
            self.id.to_string()
        };
        // Report the explicit protocol decision when there is one, otherwise
        // the geometry-derived decision or the tag still in effect.
        let decor = match self.decor {
            Decor::Server => "server",
            Decor::Client => "client",
            Decor::None => "none",
            Decor::Unknown => match (self.inferred, self.tag.as_deref()) {
                (Some(decor), _) => match decor {
                    Decor::Server => "server",
                    Decor::Client => "client",
                    _ => "none",
                },
                (None, Some("ssd-frame:ssd")) => "server",
                (None, Some("ssd-frame:csd")) => "client",
                (None, Some("ssd-frame:none")) => "none",
                (None, _) => "?",
            },
        };
        let mut s = format!(
            "win {id} app={} title={} decor={decor}",
            self.app_id.as_deref().unwrap_or("-"),
            self.title.as_deref().unwrap_or("-"),
        );
        if let Some([x, y, w, h]) = self.geometry {
            s.push_str(&format!(" geom=({x},{y},{w},{h})"));
        }
        if let Some(tag) = &self.tag {
            s.push_str(&format!(" tag={tag}"));
        }
        s
    }
}

fn log_win(win: &Rc<RefCell<WinInfo>>) {
    if !debug_logging() {
        return;
    }
    let win = win.borrow();
    if !win.is_toplevel {
        return;
    }
    debugln!("[{}]", win.summary());
}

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

fn shell_ready() -> bool {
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

/// A toplevel seen on a connection, paired with its `WinInfo`.
type WinEntry = (Rc<WlSurface>, Rc<RefCell<WinInfo>>);

/// Per-connection state shared by all handlers of one client.
struct ClientState {
    policy: DecorationPolicy,
    decorations: bool,
    kde_bound: Cell<bool>,
    xdg_bound: Cell<bool>,
    tag_manager: RefCell<Option<Rc<XdgToplevelTagManagerV1>>>,
    /// Toplevels seen on this connection, keyed by their `wl_surface`.
    wins: RefCell<Vec<WinEntry>>,
    /// Last explicit KDE decoration decision per surface. GTK creates the KDE
    /// object *before* the `xdg_surface` for that `wl_surface`, so the decision
    /// has to be remembered until the toplevel exists.
    kde_modes: RefCell<Vec<(Rc<WlSurface>, Decor)>>,
}

impl ClientState {
    fn new(policy: DecorationPolicy, decorations: bool) -> Self {
        Self {
            policy,
            decorations,
            kde_bound: Cell::new(false),
            xdg_bound: Cell::new(false),
            tag_manager: RefCell::new(None),
            wins: RefCell::new(Vec::new()),
            kde_modes: RefCell::new(Vec::new()),
        }
    }

    fn win_for_surface(&self, surface: &Rc<WlSurface>) -> Option<Rc<RefCell<WinInfo>>> {
        self.wins
            .borrow()
            .iter()
            .find(|(s, _)| Rc::ptr_eq(s, surface))
            .map(|(_, win)| win.clone())
    }

    fn kde_mode_for(&self, surface: &Rc<WlSurface>) -> Option<Decor> {
        self.kde_modes
            .borrow()
            .iter()
            .find(|(s, _)| Rc::ptr_eq(s, surface))
            .map(|(_, decor)| *decor)
    }

    /// Record an explicit KDE decoration decision and apply it to the
    /// toplevel if it already exists.
    fn set_kde_mode(&self, surface: &Rc<WlSurface>, decor: Decor, reason: &str) {
        {
            let mut modes = self.kde_modes.borrow_mut();
            if let Some((_, current)) = modes.iter_mut().find(|(s, _)| Rc::ptr_eq(s, surface)) {
                *current = decor;
            } else {
                modes.push((surface.clone(), decor));
            }
        }
        if let Some(win) = self.win_for_surface(surface) {
            win.borrow_mut().decor = decor;
            tag_from_state(self, &win, reason);
        }
    }
}

fn set_tag(state: &ClientState, win: &Rc<RefCell<WinInfo>>, tag: &str, reason: &str) {
    let (toplevel, current) = {
        let w = win.borrow();
        (w.toplevel.clone(), w.tag.clone())
    };
    if current.as_deref() == Some(tag) {
        return;
    }
    let Some(toplevel) = toplevel else {
        return;
    };
    let manager = state.tag_manager.borrow().clone();
    let Some(manager) = manager else {
        debugln!(
            "[win {}] no tag manager yet, cannot set {tag}",
            win.borrow().id
        );
        return;
    };
    if env::var_os("SSD_DECORATION_NO_TAG").is_none() {
        manager.send_set_toplevel_tag(&toplevel, tag);
    }
    let (id, app_id, title) = {
        let mut w = win.borrow_mut();
        // `decor` keeps only explicit protocol decisions. Geometry inference
        // is locked in `inferred`, while a provisional `none` stays
        // re-evaluable so a later set_window_geometry can turn an unrequested
        // toplevel into CSD.
        w.tag = Some(tag.to_string());
        debugln!("[win {}] tag={} ({reason})", w.id, tag);
        (w.id, w.app_id.clone(), w.title.clone())
    };

    if let Some(path) = env::var_os("SSD_DECORATION_DECISION_FILE") {
        let final_decision = !(tag == "ssd-frame:none" && reason == "toplevel");
        let json = format!(
            "{{\"tag\":{},\"reason\":{},\"final\":{},\"window_id\":{},\"app_id\":{},\"title\":{}}}\n",
            json_escape(tag),
            json_escape(reason),
            final_decision,
            id,
            app_id
                .as_deref()
                .map(json_escape)
                .unwrap_or_else(|| "null".into()),
            title
                .as_deref()
                .map(json_escape)
                .unwrap_or_else(|| "null".into()),
        );
        let path = std::path::PathBuf::from(path);
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn json_escape(value: &str) -> String {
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

fn decide_tag(state: &ClientState, win: &WinInfo) -> Option<TagDecision> {
    if let Some(tag) = tag_for_decor(win.decor) {
        return Some(TagDecision::Explicit(tag));
    }
    if let Some(tag) = win.inferred.and_then(tag_for_decor) {
        return Some(TagDecision::Inferred(tag));
    }
    match win.geometry {
        Some([x, y, _, _]) if x != 0 || y != 0 => {
            // A client shadow inset is direct evidence of CSD, in both
            // policies.
            Some(TagDecision::Inferred("ssd-frame:csd"))
        }
        Some(_) => {
            // No per-surface decoration object and no CSD inset. A client
            // that bound xdg-decoration and created no object for this
            // toplevel asked for no decoration (a frameless window); the
            // KDE default cannot apply to it. Only a KDE-only client
            // may rely on the KDE default mode.
            if state.xdg_bound.get() {
                Some(TagDecision::Inferred("ssd-frame:none"))
            } else {
                Some(TagDecision::Inferred(state.policy.unrequested_origin_tag(
                    state.kde_bound.get(),
                    is_wine_app_id(win.app_id.as_deref()),
                )))
            }
        }
        // Under `explicit` an unrequested toplevel is none even before it
        // reports geometry. Under `gtk-default`, wait for geometry: an absent
        // geometry is not yet evidence either way.
        None => match state.policy {
            DecorationPolicy::Explicit => Some(TagDecision::Provisional("ssd-frame:none")),
            DecorationPolicy::GtkDefault => None,
        },
    }
}

fn tag_from_state(state: &ClientState, win: &Rc<RefCell<WinInfo>>, reason: &str) {
    let decision = {
        let w = win.borrow();
        decide_tag(state, &w)
    };
    let Some(decision) = decision else {
        return;
    };
    if let TagDecision::Inferred(tag) = decision {
        win.borrow_mut().inferred = Some(decor_for_tag(tag));
    }
    set_tag(state, win, decision.tag(), reason);
}

struct ClientWlDisplay {
    state: Rc<ClientState>,
}

impl WlDisplayHandler for ClientWlDisplay {
    fn handle_get_registry(&mut self, slf: &Rc<WlDisplay>, registry: &Rc<WlRegistry>) {
        registry.set_handler(ClientWlRegistry {
            mapper: GlobalMapper::default(),
            init: false,
            state: self.state.clone(),
        });
        // We replaced the default handler, so forward the request ourselves.
        slf.send_get_registry(registry);
    }
}

struct ClientWlRegistry {
    mapper: GlobalMapper,
    init: bool,
    state: Rc<ClientState>,
}

impl WlRegistryHandler for ClientWlRegistry {
    fn handle_bind(&mut self, slf: &Rc<WlRegistry>, name: u32, id: Rc<dyn Object>) {
        match id.interface() {
            ObjectInterface::XdgWmBase => {
                id.downcast::<XdgWmBase>().set_handler(ClientXdgWmBase {
                    state: self.state.clone(),
                });
                self.mapper.forward_bind(slf, name, &id);
            }
            ObjectInterface::ZxdgDecorationManagerV1 => {
                self.state.xdg_bound.set(true);
                id.set_forward_to_server(false);
                id.downcast::<ZxdgDecorationManagerV1>()
                    .set_handler(ClientXdgDecorationManager {
                        state: self.state.clone(),
                    });
                debugln!("[client] bind zxdg_decoration_manager_v1");
            }
            ObjectInterface::OrgKdeKwinServerDecorationManager => {
                self.state.kde_bound.set(true);
                id.set_forward_to_server(false);
                let manager = id.downcast::<OrgKdeKwinServerDecorationManager>();
                manager.set_handler(ClientKdeDecorationManager {
                    state: self.state.clone(),
                });
                let mode = self.state.policy.kde_default_mode();
                manager.send_default_mode(mode.0);
                debugln!(
                    "[client] bind org_kde_kwin_server_decoration_manager (default_mode={})",
                    match mode.0 {
                        2 => "SERVER",
                        1 => "CLIENT",
                        _ => "NONE",
                    }
                );
            }
            _ => self.mapper.forward_bind(slf, name, &id),
        }
    }

    fn handle_global(
        &mut self,
        slf: &Rc<WlRegistry>,
        name: u32,
        interface: ObjectInterface,
        version: u32,
    ) {
        if !self.init {
            self.init = true;
            if self.state.decorations {
                self.mapper
                    .add_synthetic_global(slf, ObjectInterface::ZxdgDecorationManagerV1, 1);
                self.mapper.add_synthetic_global(
                    slf,
                    ObjectInterface::OrgKdeKwinServerDecorationManager,
                    1,
                );
            }
        }

        if self.state.decorations
            && interface == ObjectInterface::XdgToplevelTagManagerV1
            && self.state.tag_manager.borrow().is_none()
        {
            let manager = slf.state().create_object::<XdgToplevelTagManagerV1>(1);
            manager.set_forward_to_client(false);
            slf.send_bind(name, manager.clone());
            *self.state.tag_manager.borrow_mut() = Some(manager);
            debugln!("[client] bound xdg_toplevel_tag_manager_v1");
        }

        match interface {
            ObjectInterface::ZxdgDecorationManagerV1
            | ObjectInterface::OrgKdeKwinServerDecorationManager => {
                // Would be a real global from the compositor; never advertised by
                // Mutter today, but do not let it shadow ours.
                self.mapper.ignore_global(name);
            }
            _ => self.mapper.forward_global(slf, name, interface, version),
        }
    }

    fn handle_global_remove(&mut self, slf: &Rc<WlRegistry>, name: u32) {
        self.mapper.forward_global_remove(slf, name);
    }
}

struct ClientXdgWmBase {
    state: Rc<ClientState>,
}

impl XdgWmBaseHandler for ClientXdgWmBase {
    fn handle_get_xdg_surface(
        &mut self,
        slf: &Rc<XdgWmBase>,
        id: &Rc<XdgSurface>,
        surface: &Rc<WlSurface>,
    ) {
        let win = Rc::new(RefCell::new(WinInfo::default()));
        // A KDE decoration object is normally created before the xdg_surface;
        // carry its decision over to the toplevel.
        if let Some(decor) = self.state.kde_mode_for(surface) {
            win.borrow_mut().decor = decor;
        }
        self.state
            .wins
            .borrow_mut()
            .push((surface.clone(), win.clone()));
        id.set_handler(ClientXdgSurface {
            win,
            state: self.state.clone(),
        });
        slf.send_get_xdg_surface(id, surface);
    }
}

struct ClientXdgSurface {
    win: Rc<RefCell<WinInfo>>,
    state: Rc<ClientState>,
}

impl XdgSurfaceHandler for ClientXdgSurface {
    fn handle_get_toplevel(&mut self, slf: &Rc<XdgSurface>, id: &Rc<XdgToplevel>) {
        {
            let mut win = self.win.borrow_mut();
            win.ensure_id();
            win.is_toplevel = true;
            win.toplevel = Some(id.clone());
        }
        debugln!("[win {}] toplevel created", self.win.borrow().id);
        id.set_handler(ClientXdgToplevel {
            win: self.win.clone(),
            state: self.state.clone(),
        });
        slf.send_get_toplevel(id);
        // Apply a decoration decision that arrived before the toplevel, and
        // tag immediately when the decision is already final (for example an
        // explicit KDE request). The tag must be sent after the forwarded
        // get_toplevel, otherwise the server has no toplevel to tag yet.
        tag_from_state(&self.state, &self.win, "toplevel");
    }

    fn handle_set_window_geometry(
        &mut self,
        slf: &Rc<XdgSurface>,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
    ) {
        {
            let mut win = self.win.borrow_mut();
            win.geometry = Some([x, y, width, height]);
        }
        tag_from_state(&self.state, &self.win, "geometry");
        log_win(&self.win);
        slf.send_set_window_geometry(x, y, width, height);
    }
}

struct ClientXdgToplevel {
    win: Rc<RefCell<WinInfo>>,
    state: Rc<ClientState>,
}

impl XdgToplevelHandler for ClientXdgToplevel {
    fn handle_set_app_id(&mut self, slf: &Rc<XdgToplevel>, app_id: &str) {
        self.win.borrow_mut().set_app_id(app_id);
        tag_from_state(&self.state, &self.win, "app_id");
        log_win(&self.win);
        slf.send_set_app_id(app_id);
    }

    fn handle_set_title(&mut self, slf: &Rc<XdgToplevel>, title: &str) {
        self.win.borrow_mut().title = Some(title.to_string());
        log_win(&self.win);
        slf.send_set_title(title);
    }
}

struct ClientKdeDecorationManager {
    state: Rc<ClientState>,
}

impl OrgKdeKwinServerDecorationManagerHandler for ClientKdeDecorationManager {
    fn handle_create(
        &mut self,
        _slf: &Rc<OrgKdeKwinServerDecorationManager>,
        id: &Rc<OrgKdeKwinServerDecoration>,
        surface: &Rc<WlSurface>,
    ) {
        id.set_handler(ClientKdeDecoration {
            surface: surface.clone(),
            state: self.state.clone(),
        });
        // Creating the object is itself an explicit request for decoration.
        // The client's subsequent request_mode can still override it.
        self.state
            .set_kde_mode(surface, Decor::Server, "kde create");
        id.send_mode(OrgKdeKwinServerDecorationMode::SERVER.0);
        debugln!("[kde-deco] create -> reply SERVER");
    }
}

struct ClientKdeDecoration {
    surface: Rc<WlSurface>,
    state: Rc<ClientState>,
}

impl OrgKdeKwinServerDecorationHandler for ClientKdeDecoration {
    fn handle_release(&mut self, slf: &Rc<OrgKdeKwinServerDecoration>) {
        slf.delete_id();
    }

    fn handle_request_mode(&mut self, slf: &Rc<OrgKdeKwinServerDecoration>, mode: u32) {
        let name = match mode {
            0 => "NONE",
            1 => "CLIENT",
            2 => "SERVER",
            _ => "?",
        };
        let decor = match mode {
            2 => Decor::Server,
            1 => Decor::Client,
            _ => Decor::None,
        };
        self.state
            .set_kde_mode(&self.surface, decor, "kde request_mode");
        debugln!("[kde-deco] request_mode={mode} ({name}) -> reply same");
        slf.send_mode(mode);
    }
}

struct ClientXdgDecorationManager {
    state: Rc<ClientState>,
}

impl ZxdgDecorationManagerV1Handler for ClientXdgDecorationManager {
    fn handle_destroy(&mut self, slf: &Rc<ZxdgDecorationManagerV1>) {
        slf.delete_id();
    }

    fn handle_get_toplevel_decoration(
        &mut self,
        _slf: &Rc<ZxdgDecorationManagerV1>,
        id: &Rc<ZxdgToplevelDecorationV1>,
        toplevel: &Rc<XdgToplevel>,
    ) {
        let win = toplevel
            .try_get_handler_ref::<ClientXdgToplevel>()
            .ok()
            .map(|h| h.win.clone());
        if let Some(win) = &win {
            win.borrow_mut().decor = Decor::Server;
            set_tag(&self.state, win, "ssd-frame:ssd", "xdg server_side");
            debugln!(
                "[xdg-deco] get_toplevel_decoration for {}",
                win.borrow().summary()
            );
        } else {
            debugln!("[xdg-deco] get_toplevel_decoration for unknown toplevel");
        }
        id.set_handler(ClientXdgDecoration {
            win,
            state: self.state.clone(),
        });
        id.send_configure(ZxdgToplevelDecorationV1Mode::SERVER_SIDE);
    }
}

struct ClientXdgDecoration {
    win: Option<Rc<RefCell<WinInfo>>>,
    state: Rc<ClientState>,
}

impl ZxdgToplevelDecorationV1Handler for ClientXdgDecoration {
    fn handle_destroy(&mut self, slf: &Rc<ZxdgToplevelDecorationV1>) {
        slf.delete_id();
    }

    fn handle_set_mode(
        &mut self,
        slf: &Rc<ZxdgToplevelDecorationV1>,
        mode: ZxdgToplevelDecorationV1Mode,
    ) {
        debugln!("[xdg-deco] set_mode={} -> reply same", mode.0);
        if let Some(win) = &self.win {
            let decor = match mode.0 {
                2 => Decor::Server,
                1 => Decor::Client,
                _ => Decor::None,
            };
            win.borrow_mut().decor = decor;
            let tag = match decor {
                Decor::Server => "ssd-frame:ssd",
                Decor::Client => "ssd-frame:csd",
                _ => "ssd-frame:none",
            };
            set_tag(&self.state, win, tag, "xdg set_mode");
            log_win(win);
        }
        slf.send_configure(mode);
    }

    fn handle_unset_mode(&mut self, slf: &Rc<ZxdgToplevelDecorationV1>) {
        debugln!("[xdg-deco] unset_mode -> reply SERVER_SIDE");
        if let Some(win) = &self.win {
            win.borrow_mut().decor = Decor::Server;
            set_tag(&self.state, win, "ssd-frame:ssd", "xdg unset_mode");
        }
        slf.send_configure(ZxdgToplevelDecorationV1Mode::SERVER_SIDE);
    }
}

/// Connect to a listening proxy and wait for a `wl_display.sync` round trip.
///
/// The extension and the session helper use this before pointing new clients
/// at the socket: a leftover socket from a crashed proxy looks the same as a
/// live one, but it does not answer a registry request.
fn check_display(name: &str) -> Result<(), String> {
    let path = if Path::new(name).is_absolute() {
        Path::new(name).to_path_buf()
    } else {
        let dir = env::var_os("XDG_RUNTIME_DIR")
            .ok_or_else(|| "XDG_RUNTIME_DIR is not set".to_string())?;
        Path::new(&dir).join(name)
    };
    let mut stream = UnixStream::connect(&path)
        .map_err(|e| format!("cannot connect to {}: {e}", path.display()))?;
    let timeout = Some(Duration::from_secs(2));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);

    // wl_display.get_registry(new_id 2), then wl_display.sync(new_id 3).
    let mut request = Vec::with_capacity(24);
    for (object, opcode, argument) in [(1u32, 1u32, 2u32), (1, 0, 3)] {
        request.extend_from_slice(&object.to_ne_bytes());
        request.extend_from_slice(&(12u32 << 16 | opcode).to_ne_bytes());
        request.extend_from_slice(&argument.to_ne_bytes());
    }
    stream
        .write_all(&request)
        .map_err(|e| format!("cannot send a request: {e}"))?;

    // Events arrive in native byte order. Parse whole messages out of the
    // stream and wait for wl_callback.done on object 3. The read timeout
    // alone is not enough: a busy display could keep sending registry events.
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    let mut pending = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if std::time::Instant::now() > deadline {
            return Err("the display did not answer the sync in time".to_string());
        }
        while pending.len() >= 8 {
            let object = u32::from_ne_bytes(pending[0..4].try_into().unwrap());
            let word = u32::from_ne_bytes(pending[4..8].try_into().unwrap());
            let size = (word >> 16) as usize;
            if size < 8 || !size.is_multiple_of(4) {
                return Err("the display sent a malformed event".to_string());
            }
            if pending.len() < size {
                break;
            }
            let opcode = word & 0xffff;
            if object == 3 && opcode == 0 {
                return Ok(());
            }
            if object == 1 && opcode == 0 {
                return Err("the display reported an error".to_string());
            }
            pending.drain(..size);
        }
        let read = stream
            .read(&mut chunk)
            .map_err(|e| format!("no reply: {e}"))?;
        if read == 0 {
            return Err("the connection closed before the sync reply".to_string());
        }
        pending.extend_from_slice(&chunk[..read]);
        if pending.len() > 1 << 20 {
            return Err("the display sent too much data".to_string());
        }
    }
}

/// Parse `--check [--display NAME|NAME]` and run the probe, or exit not at all.
fn run_check(args: &[String]) {
    let mut display = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--display" => match iter.next() {
                Some(value) => display = Some(value.clone()),
                None => {
                    errln!("ssd-decoration-proxy: --display needs a name");
                    exit(2);
                }
            },
            other if !other.starts_with('-') => display = Some(other.to_string()),
            other => {
                errln!("ssd-decoration-proxy: unknown --check argument: {other}");
                exit(2);
            }
        }
    }
    let Some(display) = display.or_else(|| env::var("WAYLAND_DISPLAY").ok()) else {
        errln!("ssd-decoration-proxy: --check needs --display NAME or WAYLAND_DISPLAY");
        exit(2);
    };
    match check_display(&display) {
        Ok(()) => exit(0),
        Err(error) => {
            errln!("ssd-decoration-proxy: {display} is not a working proxy: {error}");
            exit(1);
        }
    }
}

/// Resolves a Wayland display name to a socket path without requiring the
/// path to exist. Relative names live in `XDG_RUNTIME_DIR`; absolute names are
/// used as is, matching the wl-proxy StateBuilder contract.
fn display_socket_path(name: &str, runtime_dir: Option<&str>) -> PathBuf {
    let path = Path::new(name);
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else if let Some(dir) = runtime_dir.filter(|dir| !dir.is_empty()) {
        Path::new(dir).join(path)
    } else {
        path.to_path_buf()
    };
    normalize_path(&path)
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn same_socket_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    let (Ok(meta_a), Ok(meta_b)) = (fs::metadata(a), fs::metadata(b)) else {
        return false;
    };
    meta_a.dev() == meta_b.dev() && meta_a.ino() == meta_b.ino()
}

/// Picks the Mutter display a listening proxy forwards to.
///
/// The session helper records it in `SSD_DECORATION_UPSTREAM`; a service
/// started by systemd without that file falls back to the display in the
/// user manager's environment. The listen socket itself is never a valid
/// upstream: it would make the proxy connect to its own acceptor.
fn resolve_upstream(
    listen: &str,
    upstream: Option<String>,
    display: Option<String>,
) -> Result<String, String> {
    let runtime_dir = env::var("XDG_RUNTIME_DIR").ok();
    resolve_upstream_in(listen, upstream, display, runtime_dir.as_deref())
}

fn resolve_upstream_in(
    listen: &str,
    upstream: Option<String>,
    display: Option<String>,
    runtime_dir: Option<&str>,
) -> Result<String, String> {
    let upstream = upstream
        .filter(|value| !value.is_empty())
        .or_else(|| display.filter(|value| !value.is_empty()))
        .ok_or_else(|| {
            "no upstream display: set SSD_DECORATION_UPSTREAM (or WAYLAND_DISPLAY)".to_string()
        })?;
    let listen_path = display_socket_path(listen, runtime_dir);
    let upstream_path = display_socket_path(&upstream, runtime_dir);
    if same_socket_path(&listen_path, &upstream_path) {
        return Err(format!(
            "upstream {upstream} is the proxy's own socket; \
             set SSD_DECORATION_UPSTREAM to Mutter's display"
        ));
    }
    Ok(upstream)
}

/// Re-checks the upstream against the actual listening socket after binding,
/// catching aliases such as symlinks that lexical path normalization misses.
fn reject_listener_upstream(
    listener: &ListenAcceptor,
    upstream: &str,
    runtime_dir: Option<&str>,
) -> Result<(), String> {
    let Some(listen_path) = listener.socket_path(runtime_dir) else {
        return Ok(());
    };
    let upstream_path = display_socket_path(upstream, runtime_dir);
    if same_socket_path(&listen_path, &upstream_path) {
        return Err(format!(
            "upstream {upstream} is the proxy's own socket; \
             set SSD_DECORATION_UPSTREAM to Mutter's display"
        ));
    }
    Ok(())
}

/// Uses the listening socket systemd passes in `LISTEN_FDS`, if any.
///
/// The socket unit owns the path, so the acceptor must not unlink it and the
/// proxy must not create a second socket. Without socket activation the
/// process listens on `display` itself, as in a manual session setup.
fn activated_acceptor(display: &str) -> Result<Option<ListenAcceptor>, String> {
    let Ok(count) = env::var("LISTEN_FDS") else {
        return Ok(None);
    };
    // sd_listen_fds(3) only trusts LISTEN_FDS when LISTEN_PID names this
    // process. A missing or stale PID belongs to a parent's environment.
    let Ok(pid) = env::var("LISTEN_PID") else {
        return Ok(None);
    };
    let pid: u32 = pid
        .parse()
        .map_err(|_| format!("invalid LISTEN_PID={pid:?}"))?;
    if pid != std::process::id() {
        return Ok(None);
    }
    let count: usize = count
        .parse()
        .map_err(|_| format!("invalid LISTEN_FDS={count:?}"))?;
    if count == 0 {
        return Ok(None);
    }
    if count != 1 {
        return Err(format!(
            "expected exactly one socket in LISTEN_FDS, got {count}"
        ));
    }
    if let Err(e) = uapi::fcntl_getfd(3) {
        return Err(format!("LISTEN_FDS=1 but fd 3 is not open: {e}"));
    }
    // systemd passes the first listening descriptor as fd 3.
    let fd = unsafe { OwnedFd::from_raw_fd(3) };
    let acceptor = ListenAcceptor::from_fd(fd, display)
        .map_err(|e| format!("cannot use the activated socket for {display}: {e}"))?;
    outln!("[decor] using systemd socket activation for {display}");
    Ok(Some(acceptor))
}

/// A listening Wayland socket for the session proxy.
///
/// An acceptor created here owns its socket path and removes it on drop. One
/// wrapping an inherited descriptor (systemd socket activation) leaves the
/// path to its supervisor.
struct ListenAcceptor {
    socket: OwnedFd,
    display: String,
    path: Option<String>,
    _lock_fd: Option<OwnedFd>,
}

impl ListenAcceptor {
    fn new_named(name: &str, non_blocking: bool) -> Result<Self, String> {
        validate_socket_name(name)?;
        let xrd = socket_runtime_dir()?;
        let path = format!("{xrd}/{name}");
        let socket = create_socket(non_blocking)?;
        let lock_fd = bind_socket(&socket, &xrd, name)?;
        if let Err(e) = listen_socket(&socket) {
            let _ = uapi::unlink(path.as_str());
            return Err(e);
        }
        Ok(Self {
            socket,
            display: name.to_string(),
            path: Some(path),
            _lock_fd: Some(lock_fd),
        })
    }

    /// Allocates the first free `wayland-N` name for one-program mode.
    fn new_auto(max_tries: u32) -> Result<Self, String> {
        let xrd = socket_runtime_dir()?;
        let socket = create_socket(false)?;
        for i in 1..max_tries {
            let name = format!("wayland-{i}");
            let Ok(lock_fd) = bind_socket(&socket, &xrd, &name) else {
                continue;
            };
            let path = format!("{xrd}/{name}");
            if let Err(e) = listen_socket(&socket) {
                let _ = uapi::unlink(path.as_str());
                return Err(e);
            }
            return Ok(Self {
                socket,
                display: name,
                path: Some(path),
                _lock_fd: Some(lock_fd),
            });
        }
        Err("all wayland addresses in the range 0..1000 are already in use".to_string())
    }

    fn from_fd(socket: OwnedFd, display: &str) -> Result<Self, String> {
        validate_socket_name(display)?;
        let fd = socket.as_raw_fd();
        let flags = uapi::fcntl_getfd(fd)
            .map_err(|e| format!("could not read the socket descriptor flags: {e}"))?;
        uapi::fcntl_setfd(fd, flags | c::FD_CLOEXEC)
            .map_err(|e| format!("could not set CLOEXEC on the socket: {e}"))?;
        let stat = uapi::fstat(fd).map_err(|e| format!("could not stat the socket: {e}"))?;
        if stat.st_mode & c::S_IFMT != c::S_IFSOCK {
            return Err("the inherited descriptor is not a socket".to_string());
        }
        let mut socket_type: c::c_int = 0;
        uapi::getsockopt(fd, c::SOL_SOCKET, c::SO_TYPE, &mut socket_type)
            .map_err(|e| format!("could not read the socket type: {e}"))?;
        if socket_type != c::SOCK_STREAM {
            return Err(format!(
                "the inherited socket is not SOCK_STREAM (type {socket_type})"
            ));
        }
        const SO_ACCEPTCONN: c::c_int = 30;
        let mut accepting: c::c_int = 0;
        uapi::getsockopt(fd, c::SOL_SOCKET, SO_ACCEPTCONN, &mut accepting)
            .map_err(|e| format!("could not read the socket listen state: {e}"))?;
        if accepting == 0 {
            return Err("the inherited socket is not listening".to_string());
        }
        let mut addr: c::sockaddr_un = uapi::pod_zeroed();
        uapi::getsockname(fd, &mut addr)
            .map_err(|e| format!("could not read the socket address: {e}"))?;
        if addr.sun_family as c::c_int != c::AF_UNIX {
            return Err("the inherited socket is not AF_UNIX".to_string());
        }
        Ok(Self {
            socket,
            display: display.to_string(),
            path: None,
            _lock_fd: None,
        })
    }

    fn display(&self) -> &str {
        &self.display
    }

    fn socket_path(&self, runtime_dir: Option<&str>) -> Option<PathBuf> {
        if let Some(path) = &self.path {
            return Some(normalize_path(Path::new(path)));
        }
        runtime_dir
            .filter(|dir| !dir.is_empty())
            .map(|dir| normalize_path(&Path::new(dir).join(&self.display)))
    }

    fn accept(&self) -> Result<OwnedFd, String> {
        loop {
            let res = uapi::accept4(
                self.socket.as_raw_fd(),
                sockaddr_none_mut(),
                c::SOCK_CLOEXEC,
            );
            match res {
                Ok((socket, _)) => return Ok(socket.into()),
                Err(Errno(c::EAGAIN)) => self.wait_readable()?,
                Err(Errno(c::EINTR)) => {}
                Err(Errno(c::EMFILE | c::ENFILE | c::ENOMEM | c::ENOBUFS)) => {
                    thread::sleep(Duration::from_millis(50));
                }
                Err(e) => return Err(format!("could not accept a connection: {e}")),
            }
        }
    }

    fn wait_readable(&self) -> Result<(), String> {
        let mut pfd = c::pollfd {
            fd: self.socket.as_raw_fd(),
            events: c::POLLIN,
            revents: 0,
        };
        loop {
            match uapi::poll(std::slice::from_mut(&mut pfd), -1) {
                Ok(_) => return Ok(()),
                Err(Errno(c::EINTR)) => {}
                Err(e) => {
                    return Err(format!("could not wait for an incoming connection: {e}"));
                }
            }
        }
    }
}

impl Drop for ListenAcceptor {
    fn drop(&mut self) {
        if let Some(path) = &self.path {
            // The lock file is still held here, so no other acceptor can have
            // replaced this socket in the meantime.
            let _ = uapi::unlink(path.as_str());
        }
    }
}

fn validate_socket_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.as_bytes().contains(&0)
    {
        return Err(format!("{name:?} is not a valid wayland socket name"));
    }
    Ok(())
}

fn socket_runtime_dir() -> Result<String, String> {
    match env::var("XDG_RUNTIME_DIR") {
        Ok(dir) if !dir.is_empty() => Ok(dir),
        _ => Err("XDG_RUNTIME_DIR is not set".to_string()),
    }
}

fn create_socket(non_blocking: bool) -> Result<OwnedFd, String> {
    let mut ty = c::SOCK_STREAM | c::SOCK_CLOEXEC;
    if non_blocking {
        ty |= c::SOCK_NONBLOCK;
    }
    let socket =
        uapi::socket(c::AF_UNIX, ty, 0).map_err(|e| format!("could not create a socket: {e}"))?;
    Ok(socket.into())
}

fn listen_socket(socket: &OwnedFd) -> Result<(), String> {
    uapi::listen(socket.as_raw_fd(), 1024)
        .map_err(|e| format!("could not start listening for incoming connections: {e}"))
}

fn bind_socket(socket: &OwnedFd, xrd: &str, name: &str) -> Result<OwnedFd, String> {
    let mut addr: c::sockaddr_un = uapi::pod_zeroed();
    addr.sun_family = c::AF_UNIX as _;
    let path = format!("{xrd}/{name}");
    let lock_path = format!("{path}.lock");
    if path.len() + 1 > addr.sun_path.len() {
        return Err(format!(
            "{} ({xrd:?}) is too long to form a unix socket address",
            name
        ));
    }
    let lock_fd = uapi::open(
        lock_path.as_str(),
        c::O_CREAT | c::O_CLOEXEC | c::O_RDWR | c::O_NOFOLLOW,
        0o644,
    )
    .map_err(|e| format!("could not open the lock file {lock_path}: {e}"))?;
    if let Err(e) = uapi::flock(lock_fd.raw(), c::LOCK_EX | c::LOCK_NB) {
        return Err(format!("could not lock {lock_path}: {e}"));
    }
    match uapi::lstat(path.as_str()) {
        Ok(_) => {
            let _ = uapi::unlink(path.as_str());
        }
        Err(Errno(c::ENOENT)) => {}
        Err(e) => return Err(format!("could not stat {path}: {e}")),
    }
    let sun_path = uapi::as_bytes_mut(&mut addr.sun_path[..]);
    sun_path[..path.len()].copy_from_slice(path.as_bytes());
    sun_path[path.len()] = 0;
    uapi::bind(socket.as_raw_fd(), &addr)
        .map_err(|e| format!("could not bind the socket to {path}: {e}"))?;
    if let Err(e) = uapi::chmod(path.as_str(), 0o600) {
        let _ = uapi::unlink(path.as_str());
        return Err(format!("could not set permissions on {path}: {e}"));
    }
    Ok(lock_fd.into())
}

struct ProxyClientHandler {
    _destructor: Destructor,
}

impl ClientHandler for ProxyClientHandler {}

type DestructorMap = Mutex<Option<HashMap<u64, RemoteDestructor>>>;

struct ClearDestructors<'a>(&'a DestructorMap);

impl Drop for ClearDestructors<'_> {
    fn drop(&mut self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

struct RemoveDestructor<'a> {
    id: u64,
    destructors: &'a DestructorMap,
}

impl Drop for RemoveDestructor<'_> {
    fn drop(&mut self) {
        if let Some(destructors) = &mut *self.destructors.lock().unwrap_or_else(|e| e.into_inner())
        {
            destructors.remove(&self.id);
        }
    }
}

const MAX_CLIENTS: usize = 256;

struct ClientSlot<'a>(&'a AtomicUsize);

impl Drop for ClientSlot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Accepts every client connection and serves it on its own wl-proxy state.
fn serve_clients(
    acceptor: &ListenAcceptor,
    upstream: Option<&str>,
    policy: DecorationPolicy,
) -> Result<(), String> {
    static NEXT_CLIENT: AtomicU64 = AtomicU64::new(1);
    let destructors: DestructorMap = Mutex::new(Some(HashMap::new()));
    let destructors = &destructors;
    let active_clients = AtomicUsize::new(0);
    let upstream = upstream.map(str::to_owned);
    thread::scope(|scope| {
        let _clear_destructors = ClearDestructors(destructors);
        loop {
            let socket = acceptor.accept()?;
            let id = NEXT_CLIENT.fetch_add(1, Ordering::Relaxed);
            let active = active_clients.fetch_add(1, Ordering::Relaxed) + 1;
            if active > MAX_CLIENTS {
                active_clients.fetch_sub(1, Ordering::Relaxed);
                debugln!("[decor] rejecting client {id}: {MAX_CLIENTS} clients already connected");
                continue;
            }
            let slot = ClientSlot(&active_clients);
            let name = format!("socket-{id}");
            let upstream = upstream.as_deref();
            let res = thread::Builder::new()
                .name(name.clone())
                .spawn_scoped(scope, move || {
                    let _slot = slot;
                    debugln!("[client] connection");
                    let mut builder = State::builder(Baseline::ALL_OF_THEM).with_log_prefix(&name);
                    if let Some(upstream) = upstream {
                        builder = builder.with_server_display_name(upstream);
                    }
                    let state = match builder.build() {
                        Ok(state) => state,
                        Err(e) => {
                            errln!("[decor] could not create state for client {id}: {e}");
                            return;
                        }
                    };
                    // Drop this destructor on every early return so an
                    // incomplete client never leaks the State reference cycle.
                    let state_destructor = state.create_destructor();
                    let destructor = match state.create_remote_destructor() {
                        Ok(destructor) => destructor,
                        Err(e) => {
                            errln!(
                                "[decor] could not create remote destructor for client {id}: {e}"
                            );
                            return;
                        }
                    };
                    {
                        let mut map = destructors.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(map) = map.as_mut() {
                            map.insert(id, destructor);
                        } else {
                            return;
                        }
                    }
                    let _remove_destructor = RemoveDestructor { id, destructors };
                    let socket = Rc::new(socket);
                    let client = match state.add_client(&socket) {
                        Ok(client) => client,
                        Err(e) => {
                            errln!("[decor] could not add client {id}: {e}");
                            return;
                        }
                    };
                    client.set_handler(ProxyClientHandler {
                        _destructor: state_destructor,
                    });
                    client.display().set_handler(ClientWlDisplay {
                        state: Rc::new(ClientState::new(policy, shell_ready())),
                    });
                    while state.is_not_destroyed() {
                        if let Err(e) = state.dispatch_blocking() {
                            errln!("[decor] client {id} dispatch error: {e}");
                            break;
                        }
                    }
                });
            if let Err(e) = res {
                errln!("[decor] could not spawn a client thread: {e}");
                thread::sleep(Duration::from_millis(50));
            }
        }
    })
}

/// Ask the kernel to terminate this process when its parent (the Shell
/// extension process that spawned it) dies.
fn exit_with_parent_setup() -> Result<(), String> {
    let parent = uapi::getppid();
    let res = unsafe {
        uapi::c::prctl(
            uapi::c::PR_SET_PDEATHSIG,
            uapi::c::SIGTERM,
            0 as uapi::c::c_ulong,
            0 as uapi::c::c_ulong,
            0 as uapi::c::c_ulong,
        )
    };
    if res != 0 {
        return Err(format!(
            "prctl(PR_SET_PDEATHSIG) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    // The parent may have died between process creation and prctl.
    if uapi::getppid() != parent {
        exit(0);
    }
    Ok(())
}

#[derive(Default)]
struct ModeArgs {
    listen: Option<String>,
    exit_with_parent: bool,
    program: Vec<String>,
}

fn parse_args(args: &[String]) -> ModeArgs {
    let mut parsed = ModeArgs::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--listen" => {
                if i + 1 < args.len() && !args[i + 1].starts_with('-') {
                    parsed.listen = Some(args[i + 1].clone());
                    i += 2;
                } else {
                    parsed.listen = Some("wayland-ssd".into());
                    i += 1;
                }
            }
            "--exit-with-parent" => {
                parsed.exit_with_parent = true;
                i += 1;
            }
            "--" => {
                parsed.program = args[i + 1..].to_vec();
                break;
            }
            _ => {
                parsed.program = args[i..].to_vec();
                break;
            }
        }
    }
    parsed
}

/// Runs the one-program child and forwards its exit status. The socket is
/// unlinked before the process exits, since process::exit bypasses Drop.
fn spawn_child_and_cleanup(
    command: &mut std::process::Command,
    cleanup_path: Option<String>,
) -> Result<(), String> {
    let mut child = command
        .spawn()
        .map_err(|e| format!("could not spawn client: {e}"))?;
    thread::spawn(move || {
        let status = child.wait();
        if let Some(path) = cleanup_path {
            let _ = uapi::unlink(path.as_str());
        }
        match status {
            Ok(status) => {
                if let Some(code) = status.code() {
                    exit(code);
                }
                if let Some(signal) = status.signal() {
                    let _ = uapi::raise(signal);
                    exit(1);
                }
                errln!("[decor] child terminated with neither a signal nor an exit code");
                exit(1);
            }
            Err(e) => {
                errln!("[decor] could not wait for client: {e}");
                exit(1);
            }
        }
    });
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--check") {
        run_check(&args[1..]);
    }

    let ModeArgs {
        listen,
        exit_with_parent,
        program,
    } = parse_args(&args);
    let runtime_dir = env::var("XDG_RUNTIME_DIR").ok();

    if exit_with_parent && let Err(error) = exit_with_parent_setup() {
        errln!("[decor] {error}");
        exit(2);
    }

    // Session mode: listen on a fixed socket (or the socket inherited from a
    // supervisor) and proxy every client that connects. SSD_DECORATION_UPSTREAM
    // names Mutter's display; WAYLAND_DISPLAY is the fallback.
    if listen.is_none() && program.is_empty() {
        errln!(
            "usage: ssd-decoration-proxy \
             [--listen [NAME] [--exit-with-parent] | --check [--display NAME] | -- <program> [args...]]"
        );
        exit(2);
    }

    let policy = DecorationPolicy::from_env();
    // Logged once for diagnostics; the actual decision is made per client
    // connection, so a proxy started before the extension still decorates
    // clients that connect after it.
    let ready_at_startup = shell_ready();
    outln!(
        "[decor] decoration policy={} (SSD_DECORATION_POLICY) shell_ready={ready_at_startup}",
        policy.name()
    );
    if !ready_at_startup {
        outln!(
            "[decor] the Shell extension is not running at startup; a client that connects now keeps CSD"
        );
    }

    let (listener, upstream) = match listen.as_deref() {
        Some(name) => {
            let upstream = match resolve_upstream(
                name,
                env::var("SSD_DECORATION_UPSTREAM").ok(),
                env::var("WAYLAND_DISPLAY").ok(),
            ) {
                Ok(upstream) => upstream,
                Err(error) => {
                    errln!("[decor] {error}");
                    exit(2);
                }
            };
            let activated = match activated_acceptor(name) {
                Ok(acceptor) => acceptor,
                Err(error) => {
                    errln!("[decor] {error}");
                    exit(1);
                }
            };
            let listener = match activated {
                Some(acceptor) => acceptor,
                None => match ListenAcceptor::new_named(name, false) {
                    Ok(listener) => listener,
                    Err(e) => {
                        errln!("[decor] could not create proxy: {e}");
                        exit(1);
                    }
                },
            };
            if let Err(error) =
                reject_listener_upstream(&listener, &upstream, runtime_dir.as_deref())
            {
                errln!("[decor] {error}");
                drop(listener);
                exit(2);
            }
            (listener, Some(upstream))
        }
        None => match ListenAcceptor::new_auto(1000) {
            Ok(listener) => (listener, None),
            Err(e) => {
                errln!("[decor] could not create proxy: {e}");
                exit(1);
            }
        },
    };

    match listen.as_deref() {
        Some(_) => {
            outln!(
                "[decor] listening on {} (session proxy -> {})",
                listener.display(),
                upstream.as_deref().unwrap_or("?")
            );
        }
        None => {
            outln!(
                "[decor] WAYLAND_DISPLAY={} -> {}",
                listener.display(),
                program.join(" ")
            );
            let mut command = std::process::Command::new(&program[0]);
            command
                .args(&program[1..])
                .with_wayland_display(listener.display());
            if env::var_os("SSD_DECORATION_CHILD_DEBUG").is_some() {
                command.env("WAYLAND_DEBUG", "client");
            }
            let cleanup_path = listener.path.clone();
            if let Err(e) = spawn_child_and_cleanup(&mut command, cleanup_path) {
                errln!("[decor] {e}");
                drop(listener);
                exit(1);
            }
        }
    }

    if let Err(err) = serve_clients(&listener, upstream.as_deref(), policy) {
        errln!("[decor] proxy terminated: {err}");
        drop(listener);
        exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ClientState, DecorationPolicy, WinInfo, decide_tag, parse_args, resolve_upstream,
        resolve_upstream_in,
    };

    fn origin_window() -> WinInfo {
        WinInfo {
            geometry: Some([0, 0, 100, 100]),
            ..WinInfo::default()
        }
    }

    #[test]
    fn xdg_client_without_a_decoration_object_is_frameless() {
        let state = ClientState::new(DecorationPolicy::GtkDefault, false);
        state.xdg_bound.set(true);
        let tag = decide_tag(&state, &origin_window()).unwrap().tag();
        assert_eq!(tag, "ssd-frame:none");
    }

    #[test]
    fn kde_only_origin_window_uses_the_default_mode() {
        let state = ClientState::new(DecorationPolicy::GtkDefault, false);
        state.kde_bound.set(true);
        let tag = decide_tag(&state, &origin_window()).unwrap().tag();
        assert_eq!(tag, "ssd-frame:ssd");
    }

    #[test]
    fn wine_window_without_a_decoration_protocol_is_csd() {
        for policy in [DecorationPolicy::GtkDefault, DecorationPolicy::Explicit] {
            let state = ClientState::new(policy, false);
            let win = WinInfo {
                app_id: Some("winecfg.exe".into()),
                ..origin_window()
            };
            let tag = decide_tag(&state, &win).unwrap().tag();
            assert_eq!(tag, "ssd-frame:csd");
        }
    }

    #[test]
    fn wine_app_id_match_is_case_insensitive_and_needs_an_origin_geometry() {
        let state = ClientState::new(DecorationPolicy::GtkDefault, false);
        let upper = WinInfo {
            app_id: Some("Notepad.EXE".into()),
            ..origin_window()
        };
        assert_eq!(decide_tag(&state, &upper).unwrap().tag(), "ssd-frame:csd");

        let inset = WinInfo {
            app_id: Some("notepad.exe".into()),
            geometry: Some([8, 31, 100, 100]),
            ..WinInfo::default()
        };
        assert_eq!(decide_tag(&state, &inset).unwrap().tag(), "ssd-frame:csd");

        let other = WinInfo {
            app_id: Some("org.example.app".into()),
            ..origin_window()
        };
        assert_eq!(decide_tag(&state, &other).unwrap().tag(), "ssd-frame:none");
    }

    #[test]
    fn xdg_bound_wine_window_is_still_frameless() {
        let state = ClientState::new(DecorationPolicy::GtkDefault, false);
        state.xdg_bound.set(true);
        let win = WinInfo {
            app_id: Some("notepad.exe".into()),
            ..origin_window()
        };
        assert_eq!(decide_tag(&state, &win).unwrap().tag(), "ssd-frame:none");
    }

    #[test]
    fn late_wine_app_id_reopens_a_frameless_inference() {
        let state = ClientState::new(DecorationPolicy::Explicit, false);
        let mut win = origin_window();
        // Geometry arrived before app_id, so the provisional origin decision
        // was locked as none.
        win.inferred = Some(super::Decor::None);
        assert_eq!(decide_tag(&state, &win).unwrap().tag(), "ssd-frame:none");
        win.set_app_id("notepad.exe");
        assert_eq!(decide_tag(&state, &win).unwrap().tag(), "ssd-frame:csd");
    }

    #[test]
    fn upstream_prefers_the_explicit_variable() {
        assert_eq!(
            resolve_upstream(
                "wayland-ssd",
                Some("wayland-1".into()),
                Some("wayland-0".into())
            )
            .unwrap(),
            "wayland-1"
        );
    }

    #[test]
    fn upstream_falls_back_to_the_process_display() {
        assert_eq!(
            resolve_upstream("wayland-ssd", None, Some("wayland-0".into())).unwrap(),
            "wayland-0"
        );
        assert_eq!(
            resolve_upstream("wayland-ssd", Some(String::new()), Some("wayland-0".into())).unwrap(),
            "wayland-0"
        );
    }

    #[test]
    fn upstream_rejects_its_own_socket() {
        let error = resolve_upstream(
            "wayland-ssd",
            Some("wayland-ssd".into()),
            Some("wayland-0".into()),
        )
        .unwrap_err();
        assert!(error.contains("own socket"), "{error}");
    }

    #[test]
    fn upstream_requires_a_display() {
        assert!(resolve_upstream("wayland-ssd", None, None).is_err());
        assert!(resolve_upstream("wayland-ssd", Some(String::new()), None).is_err());
    }

    #[test]
    fn upstream_rejects_absolute_and_dot_aliases_of_the_listen_socket() {
        let runtime = "/run/user/1000";
        for alias in [
            "/run/user/1000/wayland-ssd",
            "./wayland-ssd",
            "/run/user/1000/sub/../wayland-ssd",
        ] {
            assert!(
                resolve_upstream_in(
                    "wayland-ssd",
                    Some(alias.into()),
                    Some("wayland-0".into()),
                    Some(runtime),
                )
                .is_err(),
                "alias {alias} was accepted"
            );
        }
        assert_eq!(
            resolve_upstream_in(
                "wayland-ssd",
                Some("/run/user/1000/wayland-0".into()),
                Some("wayland-1".into()),
                Some(runtime),
            )
            .unwrap(),
            "/run/user/1000/wayland-0"
        );
    }

    #[test]
    fn listen_without_a_name_does_not_consume_the_next_flag() {
        let parsed = parse_args(&["--listen".into(), "--exit-with-parent".into()]);
        assert_eq!(parsed.listen.as_deref(), Some("wayland-ssd"));
        assert!(parsed.exit_with_parent);
        assert!(parsed.program.is_empty());

        let parsed = parse_args(&["--listen".into(), "wayland-custom".into()]);
        assert_eq!(parsed.listen.as_deref(), Some("wayland-custom"));
    }
}
