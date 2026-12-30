// Rounded corners and theme shadow for client-side decorated windows.
//
// The SSD frame rounds its own content; a CSD application draws its own
// square window and shadow. This tracker attaches the rounded-rectangle mask
// shader to those window actors and clips their paint volume to the visible
// frame rect (dropping the app's square CSD shadow margins), while one
// WindowChrome actor above the window draws the theme's rounded box-shadow
// and inner outline in a single analytic shader pass. The feature defers to
// Rounded Window Corners when that extension is enabled: two corner shaders
// on one actor would double the clip.

import {debugLog} from '../../infra/log.js';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {isQuarterTiledRect} from '../../core/geometry.js';
import {stateKey} from '../../core/stateKey.js';
import {normalizeCornerStyle, scaleCornerRadii}
    from '../../core/cornerStyle.js';
import {readNativeWindowTag} from '../../compat/tags.js';
import {isWindowMaximized, isX11Window} from '../../compat/window.js';
import {CloneSourceGroup} from '../../chrome/cloneSource.js';
import {DecorationSurface} from '../../chrome/decorationSurface.js';
import {TAG_SSD} from '../../core/tags.js';
import {SELF_ROUNDING} from '../../core/toolkit.js';
import {probeToolkit} from './toolkitProbe.js';
import {parseShadowColor, parseShadowText} from '../../chrome/windowChrome.js';
import {
    setX11BoundingShape,
    setX11Decoration,
    subscribeX11DecorationTexture,
} from '../x11Decorations/process.js';

const RWC_UUID = 'rounded-window-corners@ztrahmet.github.io';
const ROUNDABLE_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
]);
const DEFAULT_RADIUS = 12;

function normalizeCornerRadius(radius) {
    if (radius === null || radius === undefined)
        return null;
    return Math.max(0, Math.min(Math.round(Number(radius) || 0), 64));
}

/** A window has a client shadow when its buffer is larger/offset from its frame. */
function hasClientShadow(win, frame = null) {
    try {
        const rect = frame ?? win.get_frame_rect();
        const buffer = win.get_buffer_rect();
        return rect.x !== buffer.x || rect.y !== buffer.y ||
            rect.width !== buffer.width || rect.height !== buffer.height;
    } catch (_e) {
        return false;
    }
}

/** Whether two radius/scale snapshots hold the same values. */
function sameValues(a, b) {
    if (a === b)
        return true;
    if (!a || !b || a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i])
            return false;
    }
    return true;
}

/**
 * The clone-source interface of one CSD window, matching Frame's animation
 * and overview layer methods: the app content clone already contains the
 * window's own titlebar, and this adds the CSD chrome actor that draws the
 * rounded box shadow and outline.
 */
class CsdCloneDecorator {
    constructor(rounder, record) {
        this._rounder = rounder;
        this._record = record;
        this._group = null;
    }

    get clientActor() {
        return this._record.actor;
    }

    get _destroyed() {
        return Boolean(this._rounder?._destroyed || !this._record.actor ||
            this._record.actor.is_destroyed?.());
    }

    overviewLayers() {
        return this._rounder?.layersForRecord(this._record) ?? [];
    }

    animationLayers() {
        return this.overviewLayers();
    }

    overviewCloneSource() {
        if (this._destroyed || !this._rounder || !this._record.actor)
            return null;
        if (!this._group) {
            this._group = new CloneSourceGroup(this._record.actor, {
                win: this._record.win,
                layers: () => this._rounder?.layersForRecord(this._record) ??
                    [],
            });
        }
        this._group.sync();
        return this._group.group;
    }

    releaseOverviewCloneSource() {
        this._group?.destroy();
        this._group = null;
    }

    destroy() {
        this.releaseOverviewCloneSource();
        this._record = null;
        this._rounder = null;
    }
}

export class CsdRounder {
    constructor(settings = null) {
        this._settings = settings;
        this._enabled = true;
        this._cornerRadius = null;
        this._cornerStyle = 'round';
        this._drawShadow = true;
        this._logicalRadii = [DEFAULT_RADIUS, DEFAULT_RADIUS, DEFAULT_RADIUS,
            DEFAULT_RADIUS];
        this._userShadow = null;
        this._userBackdropShadow = null;
        this._userOutline = null;
        this._systemShadow = null;
        this._systemBackdropShadow = null;
        this._systemContrastShadow = null;
        this._systemOutline = null;
        this._systemContrastOutline = null;
        this._windows = new Map();
        this._toolkits = new Map();
        // Parsed theme shadow/outline looks, keyed by the raw style text,
        // focus and colour-scheme state so steady syncs do not reparse CSS.
        this._shadowLookCache = new Map();
        this._modeLookup = null;
        this._tagLookup = null;
        this._chromeSuppressedLookup = null;
        this._extensionsSignal = 0;
        this._rwcEnabled = false;
        this._rwcKnown = false;
        this._suspendedLogged = false;
        this._destroyed = false;
    }

    /**
     * Start extension-state tracking. Window discovery and monitor/restack
     * events come from FrameTracker through CsdRounderFeature, so the rounder
     * does not keep a second window registry lifecycle.
     */
    enable() {
        this._watchExtensions();
    }

    destroy() {
        this._destroyed = true;
        if (this._extensionsSignal) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._extensionsSignal);
            } catch (_e) {
                // bus already gone
            }
            this._extensionsSignal = 0;
        }
        for (const win of [...this._windows.keys()])
            this.forgetWindow(win);
        this._windows.clear();
        this._toolkits.clear();
        this._shadowLookCache.clear();
    }

    /**
     * Apply the enable, shadow and radius switches as one change, so a
     * settings reload does not run a full tracker sync per changed field.
     *
     * @returns {boolean} whether any input changed
     */
    applySettings({enabled = this._enabled,
        themeShadow = this._drawShadow,
        cornerRadius = this._cornerRadius,
        cornerStyle = this._cornerStyle} = {}) {
        const nextEnabled = Boolean(enabled);
        const nextShadow = Boolean(themeShadow);
        const nextRadius = normalizeCornerRadius(cornerRadius);
        const nextStyle = normalizeCornerStyle(cornerStyle);
        const changed = nextEnabled !== this._enabled ||
            nextShadow !== this._drawShadow ||
            nextRadius !== this._cornerRadius ||
            nextStyle !== this._cornerStyle;
        if (!changed)
            return false;
        this._enabled = nextEnabled;
        this._drawShadow = nextShadow;
        this._cornerRadius = nextRadius;
        this._cornerStyle = nextStyle;
        this._syncAll();
        return true;
    }

    /**
     * The theme radius and window shadow, in logical pixels.
     *
     * @param {?object} style - The user's gtk.css layer.
     * @param {?object} systemStyle - The installed libadwaita layer.
     */
    setStyle(style, systemStyle = null) {
        const fromStyle = style?.radii ?? (style?.radius !== null &&
            style?.radius !== undefined ? [style.radius, style.radius,
                style.radius, style.radius] : null);
        const fromSystem = fromStyle === null
            ? (systemStyle?.radii ?? (systemStyle?.radius !== null &&
                systemStyle?.radius !== undefined
                ? [systemStyle.radius, systemStyle.radius,
                    systemStyle.radius, systemStyle.radius] : null))
            : null;
        const radii = fromStyle ?? fromSystem;
        const nextRadii = radii
            ? radii.map(value =>
                Math.min(Math.max(Number(value) || 0, 0), 64))
            : null;
        const next = {
            userShadow: style?.shadow ?? null,
            userBackdropShadow: style?.backdropShadow ?? null,
            userOutline: style?.outline ?? null,
            systemShadow: systemStyle?.shadow ?? null,
            systemBackdropShadow: systemStyle?.backdropShadow ?? null,
            systemContrastShadow: systemStyle?.contrastShadow ?? null,
            systemOutline: systemStyle?.outline ?? null,
            systemContrastOutline: systemStyle?.contrastOutline ?? null,
        };
        if ((nextRadii === null ||
                sameValues(nextRadii, this._logicalRadii)) &&
            next.userShadow === this._userShadow &&
            next.userBackdropShadow === this._userBackdropShadow &&
            next.userOutline === this._userOutline &&
            next.systemShadow === this._systemShadow &&
            next.systemBackdropShadow === this._systemBackdropShadow &&
            next.systemContrastShadow === this._systemContrastShadow &&
            next.systemOutline === this._systemOutline &&
            next.systemContrastOutline === this._systemContrastOutline)
            return;
        if (nextRadii)
            this._logicalRadii = nextRadii;
        this._userShadow = next.userShadow;
        this._userBackdropShadow = next.userBackdropShadow;
        this._userOutline = next.userOutline;
        this._systemShadow = next.systemShadow;
        this._systemBackdropShadow = next.systemBackdropShadow;
        this._systemContrastShadow = next.systemContrastShadow;
        this._systemOutline = next.systemOutline;
        this._systemContrastOutline = next.systemContrastOutline;
        this._shadowLookCache.clear();
        this._syncAll();
    }

    /**
     * The chrome look for the current focus and accessibility state: the
     * user's layers first, then libadwaita, then a two-layer fallback so a
     * CSD window never loses its shadow entirely. The outline is drawn as an
     * inner 1 px band by ChromeEffect.
     *
     * @param {boolean} focused
     * @returns {{key: string,
     *   layers: Array<{shape: number[], color: number[]}>,
     *   outlineColor: number[], outlineWidth: number, outlineCss: string}}
     */
    _shadowLookInput(focused) {
        const settings = St.Settings.get();
        const highContrast = Boolean(settings.highContrast);
        const dark = settings.colorScheme === St.SystemColorScheme.PREFER_DARK;
        let text;
        if (highContrast) {
            text = this._systemContrastShadow ?? this._userShadow ??
                this._systemShadow;
        } else if (focused) {
            text = this._userShadow ?? this._systemShadow;
        } else {
            text = this._userBackdropShadow ?? this._systemBackdropShadow ??
                this._userShadow ?? this._systemShadow;
        }
        if (!text) {
            text = dark
                ? '0 0 0 1px rgba(255, 255, 255, 0.07), ' +
                    '0 3px 14px 3px rgba(0, 0, 0, 0.45)'
                : '0 0 0 1px rgba(0, 0, 0, 0.10), ' +
                    '0 3px 12px 3px rgba(0, 0, 0, 0.22)';
        }
        const outline = highContrast
            ? (this._systemContrastOutline ?? '#ffffff')
            : (this._userOutline ?? this._systemOutline ??
                (dark ? 'rgba(255, 255, 255, 0.07)'
                    : 'rgba(0, 0, 0, 0.10)'));
        return {
            key: stateKey([
                Boolean(focused), highContrast, dark, text, outline,
            ]),
            text,
            outline,
        };
    }

    _shadowLook(focused, input = null) {
        input ??= this._shadowLookInput(focused);
        const cached = this._shadowLookCache.get(input.key);
        if (cached)
            return cached;
        const layers = parseShadowText(input.text);
        const outlineColor = parseShadowColor(input.outline) ?? [0, 0, 0, 0];
        const look = {
            key: input.key,
            layers,
            outlineColor,
            outlineWidth: 1,
            outlineCss: input.outline,
        };
        if (this._shadowLookCache.size >= 16)
            this._shadowLookCache.clear();
        this._shadowLookCache.set(input.key, look);
        return look;
    }

    /** Begin tracking one window reported by the tracker lifecycle. */
    watchWindow(win) {
        if (this._destroyed)
            return;
        const existing = this._windows.get(win);
        if (existing) {
            // A frame drop can re-announce a watched window so a runtime
            // SSD-to-CSD change is re-evaluated by the rounder.
            this._sync(existing);
            return;
        }
        if (!ROUNDABLE_TYPES.has(win.get_window_type()) ||
            win.is_override_redirect() || win.is_skip_taskbar())
            return;
        const actor = win.get_compositor_private();
        if (!actor)
            return;
        const record = {
            win,
            actor,
            surface: new DecorationSurface(actor, {
                chromeRole: 'csd',
                ownsChrome: true,
                exposeChromeOnClient: true,
                createEffect: false,
                setDecoration: (xid, spec) => setX11Decoration(xid, spec),
                subscribeDecoration: (xid, callback) =>
                    subscribeX11DecorationTexture(xid, callback),
            }),
            toolkit: null,
            probing: true,
            syncSignature: null,
            overviewActive: false,
            geometry: null,
            contentState: null,
            chromeState: null,
            chromeRestacked: false,
            chromeVisible: false,
            bufferState: null,
            x11ShapeKey: '',
        };
        if (isX11Window(win)) {
            let xid = 0;
            try {
                xid = Number(win.xwindow) || 0;
            } catch (_e) {
                xid = 0;
            }
            if (xid > 0)
                record.surface.setX11DecorationTarget(xid);
        }
        this._windows.set(win, record);
        // Window and actor geometry notifications can arrive in either
        // order; both use the local-geometry fast path to coalesce.
        win.connectObject(
            'notify::tag', () => this._sync(record),
            'size-changed', () => this._syncGeometry(record),
            'position-changed', () => this._syncGeometry(record),
            'notify::appears-focused', () => this._sync(record),
            'notify::maximized-horizontally', () => this._sync(record),
            'notify::maximized-vertically', () => this._sync(record),
            'notify::fullscreen', () => this._sync(record),
            'notify::minimized', () => this._sync(record),
            'unmanaged', () => this.forgetWindow(win),
            this);
        actor.connectObject(
            'notify::size', () => this._syncGeometry(record),
            'notify::position', () => this._syncGeometry(record),
            // The Shell hides a window actor at the end of a workspace slide
            // or when it leaves the active workspace; the chrome must follow
            // in the same turn instead of waiting for the tracker poll.
            'notify::visible', () => this._sync(record),
            this);
        this._probeToolkit(win, record);
    }

    /** Stop tracking a window the tracker forgot or that closed. */
    forgetWindow(win) {
        const record = this._windows.get(win);
        if (!record)
            return;
        record.decorator?.destroy();
        record.decorator = null;
        this._removeEffect(record);
        record.surface?.destroy();
        record.surface = null;
        try {
            win.disconnectObject(this);
            record.actor?.disconnectObject(this);
        } catch (_e) {
            // already gone
        }
        this._windows.delete(win);
    }

    async _probeToolkit(win, record) {
        const pid = win.get_pid?.() ?? 0;
        let toolkit = this._toolkits.get(pid);
        if (toolkit === undefined) {
            toolkit = await probeToolkit(pid);
            if (this._destroyed)
                return;
            if (pid > 0)
                this._toolkits.set(pid, toolkit);
        }
        if (this._windows.get(win) !== record)
            return;
        record.toolkit = toolkit;
        record.probing = false;
        this._sync(record);
    }

    /**
     * The per-window "fullscreen to window" record, if any. A fullscreen CSD
     * window normally keeps square corners; in that mode it is a window again
     * and keeps the rounding shader.
     *
     * @param {(win: Meta.Window) => object|null} lookup
     */
    setModeLookup(lookup) {
        this._modeLookup = lookup;
        this._syncAll();
    }

    /** Resolve a window's effective decoration tag (native or proxy map). */
    setTagLookup(lookup) {
        this._tagLookup = lookup;
    }

    /**
     * App-rule chrome suppression lookup from the tracker. A matching
     * `chrome: none` rule disables CSD rounding and shadow as well as frames.
     */
    setChromeSuppressed(lookup) {
        this._chromeSuppressedLookup =
            typeof lookup === 'function' ? lookup : null;
        this._syncAll();
    }

    /** Re-evaluate the windows after a mode toggle. */
    resync() {
        this._syncAll();
    }

    /** Recreate cached offscreen buffers after the screen unlocks. */
    refreshEffects() {
        if (this._destroyed)
            return;
        for (const record of this._windows.values()) {
            if (!record.surface?.hasEffect)
                continue;
            record.surface.reset();
            record.syncSignature = null;
            record.contentState = null;
            record.chromeState = null;
            record.chromeRestacked = false;
            record.bufferState = null;
            this._sync(record);
        }
    }

    /**
     * Recheck each window's inputs after a tracker sync. Unchanged records
     * return before parsing shadows or updating chrome, so the low-frequency
     * tracker fallback stays cheap while state changes still apply in the
     * signal's own turn.
     */
    syncAll() {
        this._syncAll();
    }

    restackAll() {
        for (const record of this._windows.values()) {
            if (record.surface?.chromeVisible)
                record.surface.restackChrome(record.actor);
        }
    }

    _isRoundable(record, frame = null) {
        const win = record.win;
        if (this._destroyed || !this._enabled || this._suspendedLogged)
            return false;
        if (!this._rwcKnown || this._rwcEnabled)
            return false;
        if (record.probing)
            return false;
        if (record.toolkit && SELF_ROUNDING.has(record.toolkit))
            return false;
        if (this._tag(win) === TAG_SSD)
            return false;
        if (this._chromeSuppressed(win))
            return false;
        if (!ROUNDABLE_TYPES.has(win.get_window_type()) ||
            win.is_override_redirect() || win.is_skip_taskbar())
            return false;
        const fullscreen = Boolean(win.is_fullscreen());
        if (fullscreen && !this._modeLookup?.(win)?.windowFullscreen)
            return false;
        if (win.minimized || isWindowMaximized(win) ||
            win.maximized_horizontally || win.maximized_vertically)
            return false;
        if (isQuarterTiledRect(frame ?? win.get_frame_rect(),
            this._workAreaForWindow(win)))
            return false;
        // A fullscreen CSD window drops its client shadow margin, so the
        // shadow test would reject it; the mode already proved it is CSD.
        if (fullscreen)
            return !win.decorated;
        // A CSD window has a client shadow margin; a bare undecorated
        // surface (a game, a video) has none and stays square.
        return !win.decorated && hasClientShadow(win, frame);
    }

    _workAreaForWindow(win) {
        try {
            const count = global.display.get_n_monitors();
            if (count <= 0)
                return null;
            const monitor = Math.min(Math.max(win.get_monitor(), 0),
                count - 1);
            return global.workspace_manager.get_active_workspace()
                .get_work_area_for_monitor(monitor);
        } catch (_e) {
            return null;
        }
    }

    _tag(win) {
        if (this._tagLookup)
            return this._tagLookup(win);
        return readNativeWindowTag(win);
    }

    /** Whether an app rule suppresses decorated chrome for a window. */
    _chromeSuppressed(win) {
        try {
            return Boolean(this._chromeSuppressedLookup?.(win));
        } catch (_e) {
            return false;
        }
    }

    /** Whether a watched window is currently rounded (test hook). */
    isRoundable(win) {
        const record = this._windows.get(win);
        return Boolean(record && this._isRoundable(record));
    }

    /**
     * Follow a move/resize with a local geometry comparison: a pure move
     * only lays out the chrome actor at the new frame origin instead of
     * recomputing radii, shadow looks, effects and buffers.
     */
    _syncGeometry(record) {
        if (this._destroyed || this._windows.get(record.win) !== record)
            return;
        const actor = record.actor;
        if (!actor || actor.is_destroyed?.()) {
            this._removeEffect(record);
            return;
        }
        const win = record.win;
        const frame = win.get_frame_rect();
        if (!this._isRoundable(record, frame)) {
            this._removeEffect(record);
            return;
        }
        const actorWidth = Math.max(1, actor.width);
        const actorHeight = Math.max(1, actor.height);
        if (actorWidth <= 1 || actorHeight <= 1)
            return;
        const offsetX = Math.round(frame.x - actor.x);
        const offsetY = Math.round(frame.y - actor.y);
        const texelScale = actor.get_resource_scale() || 1;
        const geometry = record.geometry;
        const surface = record.surface;
        if (!geometry || !surface?.hasEffect || !surface?.hasChrome) {
            this._sync(record, frame);
            return;
        }
        const sameLocal = geometry.actorWidth === actorWidth &&
            geometry.actorHeight === actorHeight &&
            geometry.offsetX === offsetX &&
            geometry.offsetY === offsetY &&
            geometry.width === frame.width &&
            geometry.height === frame.height &&
            geometry.texelScale === texelScale;
        if (!sameLocal) {
            this._sync(record, frame);
            return;
        }
        if (geometry.frameX !== frame.x || geometry.frameY !== frame.y) {
            surface.layoutChrome(frame, {texelScale});
            geometry.frameX = frame.x;
            geometry.frameY = frame.y;
        }
        geometry.actorX = actor.x;
        geometry.actorY = actor.y;
    }

    _sync(record, frameHint = null) {
        if (this._destroyed || this._windows.get(record.win) !== record)
            return;
        const actor = record.actor;
        if (!actor || actor.is_destroyed?.()) {
            this._removeEffect(record);
            return;
        }
        const win = record.win;
        const frame = frameHint ?? win.get_frame_rect();
        if (!this._isRoundable(record, frame)) {
            this._removeEffect(record);
            return;
        }
        const actorWidth = Math.max(1, actor.width);
        const actorHeight = Math.max(1, actor.height);
        if (actorWidth <= 1 || actorHeight <= 1)
            return;
        // The frame/buffer rectangles are logical; the shader's actor
        // coordinates are logical too, so the theme radius is used unscaled
        // except for the squircle visual-size compensation. The resource scale
        // only antialiases the mask in framebuffer pixels.
        const rawRadii = this._cornerRadius !== null
            ? [this._cornerRadius, this._cornerRadius, this._cornerRadius,
                this._cornerRadius]
            : this._logicalRadii.map(value => Math.max(0, value));
        const radii = scaleCornerRadii(rawRadii, this._cornerStyle);
        const offsetX = Math.round(frame.x - actor.x);
        const offsetY = Math.round(frame.y - actor.y);
        const texelScale = actor.get_resource_scale() || 1;
        const focused = Boolean(win.appears_focused);
        const lookInput = this._shadowLookInput(focused);
        const minimized = Boolean(win.minimized);
        const maximized = Boolean(isWindowMaximized(win));
        const maximizedHorizontally = Boolean(win.maximized_horizontally);
        const maximizedVertically = Boolean(win.maximized_vertically);
        const fullscreen = Boolean(win.is_fullscreen());
        const windowFullscreen = fullscreen &&
            Boolean(this._modeLookup?.(win)?.windowFullscreen);
        const visible = !minimized && actor.visible &&
            actor.get_parent?.() === global.window_group;
        const overviewActive = Boolean(Main.overview.visible ||
            Main.overview.closing);
        const overviewClosed = record.overviewActive && !overviewActive;
        record.overviewActive = overviewActive;
        // Skip every style parse, effect update and chrome state/geometry
        // rebuild while the window, actor, style and visibility are steady.
        const signature = stateKey([
            actorWidth, actorHeight, frame.width, frame.height,
            offsetX, offsetY, radii, texelScale,
            focused ? 1 : 0, lookInput.key,
            minimized ? 1 : 0, maximized ? 1 : 0,
            maximizedHorizontally ? 1 : 0, maximizedVertically ? 1 : 0,
            fullscreen ? 1 : 0, windowFullscreen ? 1 : 0,
            this._enabled ? 1 : 0, this._rwcKnown ? 1 : 0,
            this._rwcEnabled ? 1 : 0, this._suspendedLogged ? 1 : 0,
            record.probing ? 1 : 0,
            this._drawShadow ? 1 : 0, visible ? 1 : 0,
            overviewActive ? 1 : 0,
            record.surface?.hasEffect ? 1 : 0,
            record.surface?.hasChrome ? 1 : 0,
            record.toolkit ?? '',
            this._cornerStyle,
        ]);
        const geometry = record.geometry;
        if (record.syncSignature === signature && geometry &&
            geometry.actorX === actor.x && geometry.actorY === actor.y &&
            geometry.frameX === frame.x && geometry.frameY === frame.y)
            return;

        const surface = record.surface;
        if (!surface)
            return;
        const x11 = isX11Window(win);
        if (x11) {
            this._syncX11BoundingShape(record, frame, offsetX, offsetY,
                radii);
        } else {
            const effectCreated = surface.ensureContent({mask: true});
            if (effectCreated) {
                debugLog(`[window-tweaks] csd round ${win.get_id()} ` +
                    `toolkit=${record.toolkit ?? 'unknown'} ` +
                    `radius=${Math.round(radii[0])}`);
            }
            const localChanged = !geometry ||
                geometry.actorWidth !== actorWidth ||
                geometry.actorHeight !== actorHeight ||
                geometry.offsetX !== offsetX ||
                geometry.offsetY !== offsetY ||
                geometry.width !== frame.width ||
                geometry.height !== frame.height ||
                geometry.texelScale !== texelScale;
            const contentState = record.contentState;
            const contentChanged = effectCreated || localChanged ||
                !contentState ||
                !sameValues(contentState.radii, radii) ||
                contentState.cornerStyle !== this._cornerStyle;
            if (contentChanged) {
                // A zero radius still masks the frame as a square through the
                // shader, clipping the application's own square shadow margin.
                // Clip the offscreen mask to the visible frame rect so a CSD
                // client's square shadow margin is neither rendered nor buffered.
                const clip = [offsetX, offsetY, offsetX + frame.width,
                    offsetY + frame.height];
                surface.updateContent({
                    attached: true,
                    enabled: true,
                    actorWidth,
                    actorHeight,
                    offsetX,
                    offsetY,
                    width: frame.width,
                    height: frame.height,
                    radii,
                    texelScale,
                    clip,
                    cornerStyle: this._cornerStyle,
                });
                record.contentState = {
                    radii: [...radii],
                    cornerStyle: this._cornerStyle,
                };
            }
        }

        // One chrome actor above the window carries the theme shadow and
        // outline for every CSD window, replacing the app's square shadow.
        const look = this._shadowLook(focused, lookInput);
        const hadChrome = surface.hasChrome;
        surface.ensureChrome();
        if (!hadChrome)
            record.chromeRestacked = false;
        const rectChanged = !geometry ||
            geometry.frameX !== frame.x ||
            geometry.frameY !== frame.y ||
            geometry.width !== frame.width ||
            geometry.height !== frame.height;
        const scaleChanged = !geometry ||
            geometry.texelScale !== texelScale;
        const needLayout = !hadChrome || rectChanged || scaleChanged;
        const chromeState = record.chromeState;
        const stateChanged = !hadChrome || !chromeState ||
            chromeState.lookKey !== look.key ||
            chromeState.drawShadow !== this._drawShadow ||
            !sameValues(chromeState.radii, radii) ||
            chromeState.cornerStyle !== this._cornerStyle;
        if (stateChanged || needLayout) {
            surface.updateChrome(stateChanged ? {
                active: true,
                cornerStyle: this._cornerStyle,
                radii,
                outlineColor: look.outlineColor,
                outlineCss: look.outlineCss,
                outlineWidth: look.outlineWidth,
                layers: this._drawShadow ? look.layers : [],
            } : null, needLayout
                ? {x: frame.x, y: frame.y,
                    width: frame.width, height: frame.height}
                : null, {texelScale});
            if (stateChanged) {
                record.chromeState = {
                    lookKey: look.key,
                    drawShadow: this._drawShadow,
                    radii: [...radii],
                    cornerStyle: this._cornerStyle,
                };
            }
        }
        if (record.chromeVisible !== visible) {
            surface.setChromeVisible(visible);
            record.chromeVisible = visible;
        }
        if (visible && !record.chromeRestacked) {
            surface.restackChrome(actor);
            record.chromeRestacked = true;
        } else if (!visible) {
            record.chromeRestacked = false;
        }
        const buffers = record.bufferState;
        if (!buffers || buffers.overviewActive !== overviewActive ||
            buffers.visible !== visible ||
            buffers.minimized !== minimized || overviewClosed) {
            surface.syncBuffers({overviewActive, overviewClosed, visible,
                minimized});
            record.bufferState = {overviewActive, visible, minimized};
        }
        record.geometry = {
            actorWidth,
            actorHeight,
            offsetX,
            offsetY,
            actorX: actor.x,
            actorY: actor.y,
            frameX: frame.x,
            frameY: frame.y,
            width: frame.width,
            height: frame.height,
            texelScale,
        };
        record.syncSignature = signature;
    }

    /** The decoration layer the CSD chrome actor contributes to a clone. */
    layersForRecord(record) {
        if (this._destroyed || !record)
            return [];
        return record.surface?.layers() ?? [];
    }

    /**
     * The per-window decorator the clone mirrors use for a CSD window actor.
     * Returns null for untracked/SSD actors (SSD frames use Frame itself).
     */
    decoratorForActor(actor) {
        if (this._destroyed)
            return null;
        for (const record of this._windows.values()) {
            if (record.actor !== actor)
                continue;
            if (!record.decorator)
                record.decorator = new CsdCloneDecorator(this, record);
            return record.decorator;
        }
        return null;
    }

    _syncX11BoundingShape(record, frame, offsetX, offsetY, radii) {
        const xid = Number(record.win?.xwindow) || 0;
        if (xid <= 0)
            return;
        const key = stateKey([
            offsetX, offsetY, frame.width, frame.height,
            radii, this._cornerStyle,
        ]);
        if (record.x11ShapeKey === key)
            return;
        record.x11ShapeKey = key;
        setX11BoundingShape(xid, {
            x: offsetX,
            y: offsetY,
            width: frame.width,
            height: frame.height,
            radii,
            cornerStyle: this._cornerStyle,
        });
    }

    _clearX11BoundingShape(record) {
        if (!record.x11ShapeKey)
            return;
        record.x11ShapeKey = '';
        const xid = Number(record.win?.xwindow) || 0;
        if (xid > 0)
            setX11BoundingShape(xid, null);
    }

    _removeEffect(record) {
        this._clearX11BoundingShape(record);
        if (!record.syncSignature && !record.surface?.hasEffect &&
            !record.surface?.hasChrome)
            return;
        record.surface?.clear();
        record.syncSignature = null;
        record.geometry = null;
        record.contentState = null;
        record.chromeState = null;
        record.chromeRestacked = false;
        record.chromeVisible = false;
        record.bufferState = null;
    }

    _syncAll() {
        for (const record of this._windows.values())
            this._sync(record);
    }

    /**
     * Rounded Window Corners and this tracker both clip the same actor. Ask
     * the Shell extension service once and follow its state changes; while
     * RWC is enabled, CSD rounding stays with it.
     */
    _watchExtensions() {
        try {
            Gio.DBus.session.call(
                'org.gnome.Shell.Extensions',
                '/org/gnome/Shell/Extensions',
                'org.gnome.Shell.Extensions', 'ListExtensions',
                null, null, Gio.DBusCallFlags.NONE, -1, null,
                (_connection, result) => {
                    if (this._destroyed)
                        return;
                    try {
                        const [extensions] =
                            _connection.call_finish(result).deep_unpack();
                        this._rwcEnabled =
                            extensions?.[RWC_UUID]?.state === 1;
                    } catch (_e) {
                        this._rwcEnabled = false;
                    }
                    this._rwcKnown = true;
                    this._logRwcState();
                    this._syncAll();
                });
            this._extensionsSignal = Gio.DBus.session.signal_subscribe(
                'org.gnome.Shell.Extensions',
                'org.gnome.Shell.Extensions',
                'ExtensionStateChanged',
                '/org/gnome/Shell/Extensions', null,
                Gio.DBusSignalFlags.NONE,
                (_connection, _sender, _path, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    try {
                        const [uuid, info] = params.deep_unpack();
                        if (uuid !== RWC_UUID)
                            return;
                        this._rwcEnabled = info?.state === 1;
                        this._rwcKnown = true;
                        this._logRwcState();
                        this._syncAll();
                    } catch (_e) {
                        // an older service with a different signature
                    }
                });
        } catch (_e) {
            this._rwcKnown = true;
        }
    }

    _logRwcState() {
        if (this._rwcEnabled && !this._suspendedLogged) {
            this._suspendedLogged = true;
            debugLog('[window-tweaks] csd rounding deferred to ' +
                'Rounded Window Corners');
        } else if (!this._rwcEnabled && this._suspendedLogged) {
            this._suspendedLogged = false;
            debugLog('[window-tweaks] csd rounding resumed');
        }
    }
}
