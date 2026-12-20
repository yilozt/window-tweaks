//! Non-panicking diagnostic output and the opt-in protocol debug switch.
//!
//! Detailed protocol logs are opt-in: writing them synchronously from every
//! client's dispatch thread can block all clients if the supervisor stops
//! draining stdout.

use std::{env, sync::OnceLock};

pub(crate) fn debug_logging() -> bool {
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
        use std::io::Write as _;
        let _ = writeln!(std::io::stdout().lock(), $($arg)*);
    }};
}

macro_rules! errln {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr().lock(), $($arg)*);
    }};
}

macro_rules! debugln {
    ($($arg:tt)*) => {{
        if $crate::debug_logging() {
            $crate::outln!($($arg)*);
        }
    }};
}

pub(crate) use debugln;
pub(crate) use errln;
pub(crate) use outln;
