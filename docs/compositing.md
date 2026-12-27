# Compositing and Shell integration

The frame is an St actor, not a window. It has no window identity and never
replaces the client in alt-tab, overview or focus handling.

## Stacking

The frame actor is a child of the client's `Meta.WindowActor`, so its
titlebar, border and rounded mask paint with the client in one subtree and
move with its allocation and transform. A single non-reactive chrome actor
remains a `global.window_group` sibling directly above the client actor to
paint shadow and outline; the client actor stays a direct child of
`global.window_group` so Mutter's stacking keeps working.

The chrome position is held with a `Clutter.BindConstraint` to the client
actor. A constraint resolves in the same allocation pass as the actor it
follows, so the chrome moves with the content instead of trailing the
`Meta.Window` rectangle by a frame during drags or resizes.

Restacking events, window creation and destruction, workspace changes and
overview transitions keep the chrome directly above its client actor in the
right order. The frame tracks client visibility directly, hides with
minimized, off-workspace, overview and fullscreen windows, and restacks all
chrome actors on active workspace changes and polls.

X11/XWayland windows present through Xwayland as normal `Meta.WindowActor`s,
so the same frame actor, `BindConstraint`, stacking order, overview and
workspace mirrors, and fullscreen/scanout decisions apply. The X11 helper only
edits X11 window properties; it does not proxy the X11 stream or add a
separate compositing path.

## Workspace animation

The Shell workspace slide clones each `Meta.WindowActor`. Because the frame is
a child of the client actor, the window clone already carries the titlebar,
border and rounded window mask; only the separate chrome actor (shadow and
outline) would be left behind. `lib/features/workspaceAnimation/mirror.js`
watches the Shell's animation groups and, for each cloned decorated window,
creates a temporary decoration-only clone source containing the chrome actor
for SSD and CSD windows.

One clone of that group is placed beside the window clone with the same
offset. The group follows the source actor position, visibility and restack
order for the duration of the slide, and is destroyed when the Shell tears the
animation group down.

## Overview previews

Overview and workspace thumbnails also draw window actors through
`Clutter.Clone`. `lib/features/overviewMirror/mirror.js` replaces the preview clone source
with a temporary composite group while the overview is open.

The mirror is driven by the overview's `showing`, `shown` and `hidden` signals
and by `child-added` notifications on the overview tree, not by the tracker
poll. New preview clones are tracked incrementally as they appear. Leaving the
overview restores every preview source and destroys all composite groups.

The composite group sits at zero opacity in the UI group and holds a clone of
the client subtree (content plus its embedded frame) and clones of the
decoration layers, fixed to the content size and local coordinates. The
preview therefore keeps its allocation while the titlebar, border and shadow
extend outside it and scale with the preview. The composite source is
destroyed when the previews are destroyed on leaving the overview.

## Fullscreen to Window

The Shell window menu gains a "Fullscreen to Window" entry when the running
Shell exposes `Meta.ExternalConstraintInfo.set_rect()` (GNOME Shell 51+). It
pins a fullscreen toplevel to a window rectangle instead of the monitor while
the client keeps its fullscreen state. A fullscreen video or page fills the
window rect, the frame keeps its rounded chrome, and a transparent hover
titlebar overlays the content for dragging and window controls. Edge handles
still resize the window, and the top panel stays visible while the mode is
active.

The frame implements this with a `Meta.ExternalConstraint`. Mutter's fullscreen
constraint runs first and sets the monitor rect; the external constraint runs
after it and replaces the rect with the remembered window rect, clamped to the
work area. Dragging updates that rect before the move. A manual resize
replaces Mutter's grab while the client is fullscreen. The last normal rect is
captured on every layout so entering the mode from a maximized window still
gets a window-sized rect.

Turning the entry on or off while the client is already fullscreen resizes it
immediately. Leaving fullscreen restores the window where the user left it.

Any non-SSD window uses the same entry, whether the proxy tagged it
`ssd-frame:csd` or it was launched directly on Mutter's socket and has no tag at
all. Their first menu open creates a dormant mode frame with only a hidden root
actor and title label, no full actor tree, effect or geometry. When the mode
turns on, the frame builds the transparent hover titlebar, controls and resize
handles on demand while the CSD rounding shader keeps the corners and theme
shadow. The dormant frame is destroyed when the window closes, gets an SSD
frame, or gets a `chrome: none` app rule.

## Fullscreen and scanout

Fullscreen windows hide the frame and disable the content effect so Mutter can
place the client buffer on the primary plane. Maximized windows also drop the
content effect and stay square. Windowed direct scanout is not possible while
Mutter composites the desktop.
