//! Wayland socket creation, upstream selection and systemd socket activation.

use std::{
    env, fs,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::fs::MetadataExt,
    },
    path::{Component, Path, PathBuf},
    thread,
    time::Duration,
};

use uapi::{Errno, c, sockaddr_none_mut};

use crate::outln;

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
pub(crate) fn resolve_upstream(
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
pub(crate) fn reject_listener_upstream(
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
pub(crate) fn activated_acceptor(display: &str) -> Result<Option<ListenAcceptor>, String> {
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
pub(crate) struct ListenAcceptor {
    socket: OwnedFd,
    display: String,
    path: Option<String>,
    _lock_fd: Option<OwnedFd>,
}

impl ListenAcceptor {
    pub(crate) fn new_named(name: &str, non_blocking: bool) -> Result<Self, String> {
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
    pub(crate) fn new_auto(max_tries: u32) -> Result<Self, String> {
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

    pub(crate) fn display(&self) -> &str {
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

    pub(crate) fn cleanup_path(&self) -> Option<String> {
        self.path.clone()
    }

    pub(crate) fn accept(&self) -> Result<OwnedFd, String> {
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

#[cfg(test)]
mod tests {
    use super::{resolve_upstream, resolve_upstream_in};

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
}
