# Changelog

## Unreleased

- Adds GNOME Shell 46–51 support behind a compatibility layer in
  `extension/lib/compat/`.
- Keeps Fullscreen to Window on GNOME Shell 51+ and hides it on 46–50, where
  `Meta.ExternalConstraintInfo.set_rect()` is unavailable.
- Delivers decoration tags to GNOME Shell 46–48 through an inherited proxy
  tag channel, since `xdg_toplevel_tag_manager_v1` starts at GNOME Shell 49.
- Reads libadwaita stylesheets from the older 1.5–1.8 resource layouts so
  GNOME Shell 46–49 get the same theme radius, shadow and outline defaults.
- Hands titlebar drags to Mutter's move grab so native edge tiling, the tile
  preview and top-edge maximize work as in stock GNOME Shell; the frame reads
  maximize and tile state from Mutter instead of caching its own tiles.
- Drops the extension-side snap preview and quarter-tile snap restore, and
  keeps a normal window's titlebar visible at the work-area top.

## Version 3

- Fixes sampled titlebar colours: borders derive from the theme's HSL offset
  and follow the matching light or dark border set.
- Fixes the frame geometry for quarter-tiled windows.
- Keeps chrome effects across screen lock and unlock.
- Hardens the decoration proxy's socket handling and client lifecycle, and
  moves it to the upstream `wl-proxy` crate.
- Reorganizes the extension and proxy modules for maintainability.

## Version 2

- Adds i18n support with a Simplified Chinese translation.
- Refreshes the preferences window wording and page titles for clarity.

## Version 1

- Adds server-side decorations and rounded corners to GNOME Shell 51 windows.
- Provides five titlebar modes, theme and content-sampled colours, and
  per-application rules.
- Bundles a static Wayland decoration proxy with fullscreen-to-window mode,
  CSD rounding, and a debug logging switch in the preferences window.
