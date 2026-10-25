use {
    crate::{acceptor::Acceptor, baseline::Baseline, state::State},
    std::{
        os::fd::AsRawFd,
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    },
    uapi::{c, c::pollfd, poll},
};

static NEXT_NAME: AtomicU64 = AtomicU64::new(1);

fn unique_name(prefix: &str) -> String {
    format!(
        "{prefix}-{}-{}",
        std::process::id(),
        NEXT_NAME.fetch_add(1, Ordering::Relaxed),
    )
}

fn socket_path(name: &str) -> PathBuf {
    PathBuf::from(std::env::var("XDG_RUNTIME_DIR").unwrap()).join(name)
}

#[test]
fn named_acceptor() {
    let name = unique_name("wl-proxy-test-named");
    let acceptor = Acceptor::new_named(&name, true).unwrap();
    assert_eq!(acceptor.display(), name);
    assert!(socket_path(&name).exists());
    assert!(acceptor.accept().unwrap().is_none());

    // A second acceptor with the same name must fail while the lock is held.
    assert!(Acceptor::new_named(&name, false).is_err());

    drop(acceptor);
    assert!(!socket_path(&name).exists());

    // Once the old acceptor is gone, the name can be reused.
    let acceptor = Acceptor::new_named(&name, false).unwrap();
    drop(acceptor);
}

#[test]
fn named_acceptor_rejects_invalid_names() {
    for name in ["", ".", "..", "a/b", "wayland\0ssd"] {
        assert!(
            Acceptor::new_named(name, true).is_err(),
            "name {name:?} should be rejected",
        );
    }
}

#[test]
fn test() {
    let acceptor = Acceptor::new(1000, true).unwrap();

    assert!(acceptor.accept().unwrap().is_none());

    let poll = || {
        poll(
            &mut [pollfd {
                fd: acceptor.socket().as_raw_fd(),
                events: c::POLLIN,
                revents: 0,
            }],
            0,
        )
        .unwrap()
    };

    assert_eq!(poll(), 0);

    State::builder(Baseline::ALL_OF_THEM)
        .with_server_display_name(acceptor.display())
        .build()
        .unwrap();

    assert_eq!(poll(), 1);
    assert!(acceptor.accept().unwrap().is_some());
    assert_eq!(poll(), 0);
}
