%global debug_package %{nil}
%global cargo_home %{_builddir}/cargo-home

Name:           ssd-frame
Version:        0.1.0
Release:        1%{?dist}
Summary:        GNOME Shell frame for server-side Wayland decorations
License:        GPL-3.0-or-later
URL:            https://github.com/yilozt/gnome-ssd-proxy
Source0:        %{name}-%{version}.tar.gz
BuildRequires:  cargo
BuildRequires:  rust
BuildRequires:  pkgconfig
BuildRequires:  gtk4-devel
BuildRequires:  libadwaita-devel
BuildRequires:  libdrm-devel
BuildRequires:  mesa-libgbm-devel
BuildRequires:  libxkbcommon-devel
BuildRequires:  wayland-devel
BuildRequires:  wayland-protocols-devel
BuildRequires:  systemd-rpm-macros
Requires:       gtk4
Requires:       libadwaita
Requires:       libdrm
Requires:       mesa-libgbm
Requires:       libxkbcommon
Requires:       wayland-server
Requires:       systemd
Requires:       glib2
Requires:       dconf
Recommends:     gnome-shell

%description
A per-user decoration proxy that tags server-side-decoration Wayland clients,
plus a GNOME Shell extension that draws their titlebar, controls, border and
shadow. The client stays a normal Mutter window; client-side decoration
applications are left untouched.

The package ships systemd user unit templates, a user preset, an autostart
setup entry and the GNOME Shell extension under /usr/share/gnome-shell. It
intentionally does not enable a system-manager unit; each user runs
`ssd-decoration-session --setup` from their session. The legacy router, nested
frame and settings app are still installed until that backend is removed.

%prep
%autosetup -n %{name}-%{version}

%build
export CARGO_HOME=%{cargo_home}
for asset in \
    extension/Cargo.toml \
    data/org.gnome.shell.extensions.window-tweaks.Settings.desktop \
    data/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg; do
    if [ ! -e "$asset" ]; then
        echo "error: release build is missing $asset" >&2
        exit 1
    fi
done
cargo build --release --package ssd-decoration-proxy --package ssd-frame --package extension/prefs.js --package ssd-decoration-proxy

%install
install -Dm755 target/release/ssd-decoration-proxy %{buildroot}%{_bindir}/ssd-decoration-proxy
install -Dm755 target/release/ssd-frame %{buildroot}%{_bindir}/ssd-frame
install -Dm755 target/release/extension/prefs.js %{buildroot}%{_bindir}/extension/prefs.js
install -Dm755 target/release/ssd-decoration-proxy %{buildroot}%{_bindir}/ssd-decoration-proxy
# The installer stages the schema XMLs and settings desktop/icon but not
# gschemas.compiled; glib2's file trigger compiles the system schema directory.
%{_builddir}/%{name}-%{version}/apps/ssd-decoration-proxy/script/install-session.sh \
    --system \
    --prefix %{_prefix} \
    --sysconfdir %{_sysconfdir} \
    --destdir %{buildroot}
install -Dm644 LICENSE %{buildroot}%{_datadir}/licenses/%{name}/LICENSE

%files
%{_bindir}/ssd-decoration-proxy
%{_bindir}/ssd-frame
%{_bindir}/extension/prefs.js
%{_bindir}/ssd-decoration-proxy
%{_bindir}/ssd-decoration-session
%{_prefix}/lib/systemd/user/ssd-decoration-proxy.service
%{_prefix}/lib/systemd/user/ssd-decoration-proxy.socket
%{_prefix}/lib/systemd/user-preset/80-ssd-decoration-proxy.preset
%{_sysconfdir}/xdg/autostart/ssd-decoration-session-setup.desktop
%{_datadir}/gnome-shell/extensions/ssd-frame@local
%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml
%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.ssd-frame.gschema.xml
%{_datadir}/applications/org.gnome.shell.extensions.window-tweaks.Settings.desktop
%{_datadir}/icons/hicolor/scalable/apps/org.gnome.shell.extensions.window-tweaks.Settings.svg
%{_datadir}/doc/ssd-frame
%license LICENSE

%changelog
* Mon Oct 26 2026 SSD Frame Maintainers <packaging@ssd-frame.invalid> - 0.1.0-1
- Initial package
