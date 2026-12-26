//! Decoration negotiation policy and Wayland protocol handlers.

use std::{
    cell::{Cell, RefCell},
    env,
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
};

use wl_proxy::{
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
};

use crate::{debug_logging, debugln, errln, tags::TagPublisher};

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
pub(crate) enum DecorationPolicy {
    /// Advertise KDE `default_mode=SERVER`; this is what GTK default-titlebar
    /// windows rely on to drop CSD without a per-surface request.
    #[default]
    GtkDefault,
    /// Advertise KDE `default_mode=CLIENT`. Only an explicit server-side
    /// request is tagged SSD; an unrequested toplevel stays CSD/frameless.
    Explicit,
}

impl DecorationPolicy {
    pub(crate) fn from_env() -> Self {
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

    pub(crate) fn name(self) -> &'static str {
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
    /// Identity of this client connection for the tag channel fallback.
    client_id: u64,
    client_pid: u32,
    publisher: Option<TagPublisher>,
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
            client_id: 0,
            client_pid: 0,
            publisher: None,
        }
    }

    fn with_identity(mut self, client_id: u64, client_pid: u32, publisher: TagPublisher) -> Self {
        self.client_id = client_id;
        self.client_pid = client_pid;
        self.publisher = Some(publisher);
        self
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

fn publish_win(state: &ClientState, win: &Rc<RefCell<WinInfo>>) {
    let Some(publisher) = &state.publisher else {
        return;
    };
    // The channel carries tags on 46-48 and client-PID/toplevel metadata on
    // 49+, where Mutter reads the decoration tag natively but reports the
    // proxy's PID for the proxied Wayland surface.
    let w = win.borrow();
    if !w.is_toplevel || w.id == 0 {
        return;
    }
    publisher.set_entry(
        state.client_id,
        w.id,
        state.client_pid,
        w.app_id.as_deref(),
        w.title.as_deref(),
        w.geometry,
        w.tag.as_deref(),
    );
}

fn set_tag(state: &ClientState, win: &Rc<RefCell<WinInfo>>, tag: &str, reason: &str) {
    let (toplevel, current) = {
        let w = win.borrow();
        (w.toplevel.clone(), w.tag.clone())
    };
    if current.as_deref() == Some(tag) {
        publish_win(state, win);
        return;
    }
    let Some(toplevel) = toplevel else {
        return;
    };
    match state.tag_manager.borrow().clone() {
        Some(manager) => {
            if env::var_os("SSD_DECORATION_NO_TAG").is_none() {
                manager.send_set_toplevel_tag(&toplevel, tag);
            }
        }
        None => {
            debugln!(
                "[win {}] no tag manager; publishing {tag} on the tag channel",
                win.borrow().id
            );
        }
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
    publish_win(state, win);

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

pub(crate) struct ClientWlDisplay {
    state: Rc<ClientState>,
}

impl ClientWlDisplay {
    pub(crate) fn with_identity(
        policy: DecorationPolicy,
        decorations: bool,
        client_id: u64,
        client_pid: u32,
        publisher: TagPublisher,
    ) -> Self {
        Self {
            state: Rc::new(
                ClientState::new(policy, decorations)
                    .with_identity(client_id, client_pid, publisher),
            ),
        }
    }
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
        publish_win(&self.state, &self.win);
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
        publish_win(&self.state, &self.win);
        log_win(&self.win);
        slf.send_set_app_id(app_id);
    }

    fn handle_set_title(&mut self, slf: &Rc<XdgToplevel>, title: &str) {
        self.win.borrow_mut().title = Some(title.to_string());
        publish_win(&self.state, &self.win);
        log_win(&self.win);
        slf.send_set_title(title);
    }

    fn handle_destroy(&mut self, slf: &Rc<XdgToplevel>) {
        let id = self.win.borrow().id;
        if id != 0
            && let Some(publisher) = &self.state.publisher
        {
            publisher.remove(self.state.client_id, id);
        }
        self.state
            .wins
            .borrow_mut()
            .retain(|(_, win)| !Rc::ptr_eq(win, &self.win));
        if let Err(error) = slf.try_send_destroy() {
            debugln!("[win {id}] could not forward xdg_toplevel.destroy: {error}");
        }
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
