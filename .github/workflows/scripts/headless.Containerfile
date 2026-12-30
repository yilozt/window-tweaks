# Minimal headless GNOME Shell image for the integration test suite.
#
# It carries the GNOME Shell runtime, GTK4/GJS client runtime and GI bindings,
# the Wayland protocol tools needed by build-probe.sh and Rust for the local
# proxy/perf build (INSTALL_RUST=0 builds a smaller runtime-only image; CI
# supplies a prebuilt static proxy built by the musl-release job). The repository is
# mounted read-only by .github/workflows/scripts/headless.sh; artifacts stay in the
# mounted /artifacts volume.
#
# Build with:
#   .github/workflows/scripts/headless.sh --build
#
# fonts-dejavu-core provides a guaranteed system font for the proxy title-text
# glyph assertions in the headless integration tests.
#
# syntax=docker/dockerfile:1

ARG BASE_IMAGE=ubuntu:24.04
FROM ${BASE_IMAGE}

ARG APT_MIRROR=http://archive.ubuntu.com/ubuntu
ARG INSTALL_RUST=1
ARG RUST_VERSION=1.89.0
ARG RUSTUP_DIST_SERVER=https://static.rust-lang.org

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    GTK_A11Y=none

RUN find /etc/apt -maxdepth 2 -type f \
        \( -name '*.list' -o -name '*.sources' \) \
        -exec sed -i -E \
        "s#https?://(archive|security|old-releases)\.ubuntu\.com/ubuntu/?#${APT_MIRROR%/}#g" {} + \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
        gnome-shell \
        gjs \
        fonts-dejavu-core \
        gettext \
        libglib2.0-bin \
        gsettings-desktop-schemas \
        dconf-cli \
        dconf-gsettings-backend \
        dbus \
        dbus-bin \
        gir1.2-gtk-4.0 \
        gir1.2-adw-1 \
        gir1.2-gdkpixbuf-2.0 \
        libgtk-4-1 \
        libadwaita-1-0 \
        librsvg2-common \
        unzip \
        xwayland \
        xvfb \
        libegl1 \
        libgles2 \
        libegl-mesa0 \
        libgl1-mesa-dri \
        libglx-mesa0 \
        libgbm1 \
        libdrm2 \
        libxkbcommon0 \
        libxkbcommon-x11-0 \
        xkb-data \
        libwayland-client0 \
        libwayland-server0 \
        build-essential \
        pkg-config \
        libwayland-dev \
        libwayland-bin \
        libx11-dev \
        libxext-dev \
        libxfixes-dev \
        libxkbcommon-dev \
        python3 \
        git \
        procps \
        util-linux \
        coreutils \
        sed \
        grep \
        findutils \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /run/systemd/seats \
 && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

RUN if [ "$INSTALL_RUST" = 1 ]; then \
        apt-get update && \
        apt-get install -y --no-install-recommends curl ca-certificates && \
        curl --proto '=https' --tlsv1.2 -sSf \
            "$RUSTUP_DIST_SERVER/rustup/dist/$(uname -m)-unknown-linux-gnu/rustup-init" \
            -o /tmp/rustup-init && \
        chmod +x /tmp/rustup-init && \
        /tmp/rustup-init -y --profile minimal \
            --default-toolchain "$RUST_VERSION" && \
        rm -f /tmp/rustup-init && \
        rm -rf /var/lib/apt/lists/*; \
    fi

ENV PATH=/root/.cargo/bin:${PATH}

WORKDIR /work

CMD ["bash"]
