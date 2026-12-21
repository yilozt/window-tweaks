//! Client accept loop and per-client wl-proxy State lifecycle.

use std::{
    collections::HashMap,
    rc::Rc,
    sync::{
        Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};

use wl_proxy::{
    baseline::Baseline,
    client::ClientHandler,
    state::{Destructor, RemoteDestructor, State},
};

use crate::{
    acceptor::ListenAcceptor,
    debugln,
    decoration::{ClientWlDisplay, DecorationPolicy},
    errln,
    readiness::shell_ready,
    tags::TagPublisher,
};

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

fn peer_pid(fd: std::os::fd::RawFd) -> u32 {
    let mut cred: uapi::c::ucred = uapi::pod_zeroed();
    match uapi::getsockopt(fd, uapi::c::SOL_SOCKET, uapi::c::SO_PEERCRED, &mut cred) {
        Ok(_) if cred.pid > 0 => cred.pid as u32,
        Ok(_) => 0,
        Err(error) => {
            debugln!("[client] could not read peer credentials: {error}");
            0
        }
    }
}

struct ClientSlot<'a>(&'a AtomicUsize);

impl Drop for ClientSlot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Accepts every client connection and serves it on its own wl-proxy state.
pub(crate) fn serve_clients(
    acceptor: &ListenAcceptor,
    upstream: Option<&str>,
    policy: DecorationPolicy,
) -> Result<(), String> {
    static NEXT_CLIENT: AtomicU64 = AtomicU64::new(1);
    let destructors: DestructorMap = Mutex::new(Some(HashMap::new()));
    let destructors = &destructors;
    let active_clients = AtomicUsize::new(0);
    let upstream = upstream.map(str::to_owned);
    let tags = TagPublisher::new();
    let tags = &tags;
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
                    let _tag_guard = tags.client_guard(id);
                    let client_pid = peer_pid(std::os::fd::AsRawFd::as_raw_fd(&socket));
                    debugln!("[client] connection pid={client_pid}");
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
                    client.display().set_handler(ClientWlDisplay::with_identity(
                        policy,
                        shell_ready(),
                        id,
                        client_pid,
                        tags.clone(),
                    ));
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
