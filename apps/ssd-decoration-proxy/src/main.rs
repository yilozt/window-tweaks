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
//! The extension reads the tag via `Meta.Window.get_tag()` on GNOME Shell 49+
//! and from the inherited tag channel (`tags.rs`) on 46–48, where Mutter does
//! not implement `xdg_toplevel_tag_manager_v1`.
//!
//! `--check --display NAME` connects to a listening proxy and waits for a
//! `wl_display.sync` round trip. A path check alone cannot tell a live proxy
//! from a socket left behind by a crashed one; the extension uses this probe
//! before it points new launches at the socket.
//!
//! Session mode (`--listen NAME`, or a socket inherited from systemd through
//! `LISTEN_FDS`) forwards to `SSD_DECORATION_UPSTREAM`, falling back to
//! `WAYLAND_DISPLAY`; the listen socket itself is refused as an upstream.

mod acceptor;
mod decoration;
mod logging;
mod probe;
mod readiness;
mod serve;
mod tags;
mod x11;

pub(crate) use logging::{debug_logging, debugln, errln, outln};

use std::{env, os::unix::process::ExitStatusExt, process::exit, thread};

use {
    acceptor::{ListenAcceptor, activated_acceptor, reject_listener_upstream, resolve_upstream},
    decoration::DecorationPolicy,
    probe::run_check,
    readiness::shell_ready,
    serve::serve_clients,
};

use wl_proxy::simple::SimpleCommandExt;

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
    x11_decorations: bool,
    x11_restore: bool,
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
            "--x11-decorations" => {
                parsed.x11_decorations = true;
                i += 1;
            }
            "--x11-restore" => {
                parsed.x11_restore = true;
                i += 1;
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
        x11_decorations,
        x11_restore,
        exit_with_parent,
        program,
    } = parse_args(&args);
    let runtime_dir = env::var("XDG_RUNTIME_DIR").ok();

    if exit_with_parent && let Err(error) = exit_with_parent_setup() {
        errln!("[decor] {error}");
        exit(2);
    }

    if x11_restore {
        if x11_decorations || listen.is_some() || !program.is_empty() {
            errln!("usage: ssd-decoration-proxy --x11-restore");
            exit(2);
        }
        if let Err(error) = x11::restore() {
            errln!("[decor] {error}");
            exit(1);
        }
        return;
    }

    if x11_decorations {
        if listen.is_some() || !program.is_empty() {
            errln!("usage: ssd-decoration-proxy --x11-decorations [--exit-with-parent]");
            exit(2);
        }
        if let Err(error) = x11::run() {
            errln!("[decor] {error}");
            exit(1);
        }
        return;
    }

    // Session mode: listen on a fixed socket (or the socket inherited from a
    // supervisor) and proxy every client that connects. SSD_DECORATION_UPSTREAM
    // names Mutter's display; WAYLAND_DISPLAY is the fallback.
    if listen.is_none() && program.is_empty() {
        errln!(
            "usage: ssd-decoration-proxy \
             [--listen [NAME] [--exit-with-parent] | --x11-decorations [--exit-with-parent] \
             | --x11-restore [--exit-with-parent] | --check [--display NAME] \
             | -- <program> [args...]]"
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
            let cleanup_path = listener.cleanup_path();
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
    use super::parse_args;

    #[test]
    fn listen_without_a_name_does_not_consume_the_next_flag() {
        let parsed = parse_args(&["--listen".into(), "--exit-with-parent".into()]);
        assert_eq!(parsed.listen.as_deref(), Some("wayland-ssd"));
        assert!(parsed.exit_with_parent);
        assert!(parsed.program.is_empty());

        let parsed = parse_args(&["--listen".into(), "wayland-custom".into()]);
        assert_eq!(parsed.listen.as_deref(), Some("wayland-custom"));
    }

    #[test]
    fn x11_mode_accepts_exit_with_parent_in_either_order() {
        for args in [
            ["--x11-decorations", "--exit-with-parent"],
            ["--exit-with-parent", "--x11-decorations"],
        ] {
            let parsed = parse_args(&args.map(String::from));
            assert!(parsed.x11_decorations);
            assert!(parsed.exit_with_parent);
            assert!(parsed.listen.is_none());
            assert!(parsed.program.is_empty());
        }
    }

    #[test]
    fn x11_restore_parses_alone_and_with_exit_with_parent() {
        let parsed = parse_args(&["--x11-restore".into()]);
        assert!(parsed.x11_restore);
        assert!(!parsed.x11_decorations);
        assert!(parsed.listen.is_none());
        assert!(parsed.program.is_empty());

        let parsed = parse_args(&["--exit-with-parent".into(), "--x11-restore".into()]);
        assert!(parsed.x11_restore);
        assert!(parsed.exit_with_parent);
    }
}
