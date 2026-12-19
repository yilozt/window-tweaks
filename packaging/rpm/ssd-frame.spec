%global debug_package %{nil}
%global cargo_home %{_builddir}/cargo-home

Name:           ssd-frame
Version:        0.1.0
Release:        1%{?dist}
Summary:        GNOME Shell frame for server-side Wayland decorations
License:        GPL-3.0-or-later
URL:            https://github.com/yilozt/window-tweaks
Source0:        %{name}-%{version}.tar.gz
BuildRequires:  cargo
BuildRequires:  rust
BuildRequires:  pkgconfig
Requires:       glib2
Requires:       dconf
Recommends:     gnome-shell

%description
A GNOME Shell extension and bundled Wayland decoration proxy that draws
server-side decorations around tagged windows while the client stays a normal
Mutter window. The extension starts and stops the proxy itself.

The package ships the Shell extension under /usr/share/gnome-shell and its
settings schema. No service unit or login entry is installed; each user
enables the extension with `gnome-extensions enable window-tweaks@yilozt` and
the extension manages the bundled proxy for that Shell session.

%prep
%autosetup -n %{name}-%{version}

%build
export CARGO_HOME=%{cargo_home}
cargo build --release --package ssd-decoration-proxy

%install
# The installer stages the extension with its bundled proxy, schema and docs,
# but not gschemas.compiled; glib2's file trigger compiles the schema directory.
%{_builddir}/%{name}-%{version}/extension/script/install.sh \
    --system \
    --prefix %{_prefix} \
    --destdir %{buildroot} \
    --bin %{_builddir}/%{name}-%{version}/target/release/ssd-decoration-proxy

%files
%{_datadir}/gnome-shell/extensions/window-tweaks@yilozt
%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.window-tweaks.gschema.xml
%{_datadir}/doc/ssd-frame
%license LICENSE
%license wl-proxy/LICENSE-MIT
%license wl-proxy/LICENSE-APACHE

%changelog
* Mon Oct 26 2026 Window Tweaks Maintainers <packaging@window-tweaks.invalid> - 0.1.0-1
- Initial package with the bundled proxy in the Shell extension
