// Chrome mode contract.
//
// A chrome mode describes how the frame treats the window's chrome: whether
// it reserves a strip above the client, how the titlebar is built, and which
// pointer/transition hooks it needs. Implementations live in lib/modes/ and
// register themselves through modes/registry.js.
//
// Each mode declares a policy of pure flags consumed by core/geometry.js, so
// geometry decisions never branch on individual mode ids. The class only
// defines defaults and a small static factory; it deliberately has no
// GI/Shell imports so modes and their geometry stay unit-testable without a
// running Shell.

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
        overlayFromTiled: true,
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
