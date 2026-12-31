// Chrome mode contract.
//
// A chrome mode describes how the frame treats the window's chrome: whether
// it reserves a strip above the client, how the titlebar is built, and which
// pointer/transition hooks it needs. Implementations live in lib/modes/ and
// register themselves through modes/registry.js.
//
// Each mode declares its normal titlebar behaviour and how maximized/tiled
// windows derive theirs. By default tiled behaviour is the normal behaviour;
// modes may mark it configurable for the shared maximized-titlebar setting.
// The class only defines defaults and pure helpers; it deliberately has no
// GI/Shell imports so modes and geometry stay unit-testable without a Shell.

export const MAXIMIZED_TITLEBAR_MODES = Object.freeze(['inherit', 'sliding']);

export const TITLEBAR_BEHAVIOR = Object.freeze({
    RESERVED: 'reserved',
    SLIDING: 'sliding',
    CAPSULE: 'capsule',
    OVERLAY: 'overlay',
    COMPACT_OVERLAY: 'compact-overlay',
});

export function normalizeMaximizedTitlebarMode(value) {
    return value === 'sliding' ? 'sliding' : 'inherit';
}

/**
 * Derive the normal and maximized/tiled titlebar behaviours for a policy.
 * Modes with `tiledTitlebarBehavior: 'configurable'` may switch their tiled
 * behaviour to hover sliding; every other mode keeps its normal behaviour.
 */
export function resolveTitlebarBehaviors(policy = null,
    maximizedTitlebarMode = 'inherit') {
    const normal = policy?.normalTitlebarBehavior ??
        TITLEBAR_BEHAVIOR.RESERVED;
    const mode = normalizeMaximizedTitlebarMode(maximizedTitlebarMode);
    const configurable = policy?.tiledTitlebarBehavior === 'configurable';
    const tiled = configurable && mode === 'sliding'
        ? TITLEBAR_BEHAVIOR.SLIDING : normal;
    return {
        mode,
        normal,
        tiled,
        configurable,
        override: configurable && mode === 'sliding',
    };
}

export class ChromeMode {
    static id = '';
    static reserveStrip = false;
    static policy = Object.freeze({
        border: false,
        sliding: false,
        capsule: false,
        hoverTransparent: false,
        floating: false,
        compact: false,
        hoverPoll: false,
        overlayFromTransition: false,
        reserveStrip: false,
        normalTitlebarBehavior: TITLEBAR_BEHAVIOR.RESERVED,
        tiledTitlebarBehavior: 'inherit',
    });

    static barHeight(settings) {
        return settings?.height ?? 0;
    }

    static create(ctx = null) {
        return new this(ctx);
    }

    constructor(ctx = null) {
        this.ctx = ctx;
        this.id = this.constructor.id;
        this.reserveStrip = this.constructor.reserveStrip;
    }

    barHeight(settings) {
        return this.constructor.barHeight(settings);
    }

    /** Pure decision policy consumed by core/geometry.js. */
    get policy() {
        return this.constructor.policy;
    }

    /** Resolved normal vs maximized/tiled titlebar behaviour. */
    titlebarBehaviors(maximizedTitlebarMode = 'inherit') {
        return resolveTitlebarBehaviors(this.policy, maximizedTitlebarMode);
    }

    /** Pure geometry strategy for the mode; returns frame coordinates. */
    geometry(_state) {
        return {};
    }

    /** Optional transition flags folded into the frame geometry state. */
    transitionState() {
        return null;
    }

    /** Titlebar overlay style class for the current overlay geometry. */
    overlayClass(overlay) {
        return overlay;
    }

    /** Optional: extend or replace the titlebar actor structure once. */
    build(_ctx) {}

    /** Synchronize visuals after a setting, theme or window state change. */
    apply(_ctx) {}

    /** Return true when the mode consumes the pointer event. */
    onPointer(_ctx, _x, _y) {
        return false;
    }

    /** Optional log name for a floating pill opened by this mode. */
    pillName() {
        return null;
    }

    open(_ctx, _immediate) {}

    close(_ctx, _immediate) {}

    destroy(_ctx) {}
}
