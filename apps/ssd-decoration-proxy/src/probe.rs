//! `--check` liveness handshake against a listening proxy.

use std::{
    env,
    io::{Read, Write},
    os::unix::net::UnixStream,
    path::Path,
    process::exit,
    time::Duration,
};

use crate::errln;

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
pub(crate) fn run_check(args: &[String]) {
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
