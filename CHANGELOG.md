# Changelog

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
