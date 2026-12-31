// Standalone pure-logic tests for the chrome mode interface and registry.
//
// Run with: gjs -m tests/test-modes.gjs
// No GNOME Shell, GI module or display is touched.

import {
    ChromeMode,
    MAXIMIZED_TITLEBAR_MODES,
    TITLEBAR_BEHAVIOR,
    normalizeMaximizedTitlebarMode,
    resolveTitlebarBehaviors,
} from '../extension/lib/core/mode.js';
import {
    CHROME_MODES,
    getMode,
    modePolicyFor,
    modeTitlebarBehaviorsFor,
    registerMode,
} from '../extension/lib/modes/registry.js';
import {AlwaysMode} from '../extension/lib/modes/always.js';
import {BorderMode} from '../extension/lib/modes/border.js';
import {SlidingMode} from '../extension/lib/modes/sliding.js';
import {CapsuleMode} from '../extension/lib/modes/capsule.js';
import {HoverTransparentMode} from '../extension/lib/modes/hoverTransparent.js';
import {CompactOverlayMode} from '../extension/lib/modes/compactOverlay.js';

let checks = 0;

function assert(condition, label) {
    checks++;
    if (!condition)
        throw new Error(`FAIL: ${label}`);
}

function check(value, expected, label) {
    assert(Object.is(value, expected),
        `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
}

// Base contract defaults.
{
    check(ChromeMode.id, '', 'base id');
    check(ChromeMode.reserveStrip, false, 'base reserveStrip');
    check(ChromeMode.barHeight({height: 40}), 40, 'base barHeight');
    check(ChromeMode.policy.reserveStrip, false, 'base policy reserveStrip');
    check(ChromeMode.policy.normalTitlebarBehavior,
        TITLEBAR_BEHAVIOR.RESERVED, 'base normal titlebar behavior');
    check(ChromeMode.policy.tiledTitlebarBehavior, 'inherit',
        'base tiled titlebar behavior inherits');
    const ctx = {marker: true};
    const mode = ChromeMode.create(ctx);
    check(mode.id, '', 'instance id');
    check(mode.reserveStrip, false, 'instance reserveStrip');
    check(Object.keys(mode.geometry({})).length, 0, 'geometry default empty');
    check(mode.onPointer(ctx, 0, 0), false, 'onPointer default');
    const baseBehaviors = mode.titlebarBehaviors('sliding');
    check(baseBehaviors.mode, 'sliding', 'base behaviors setting mode');
    check(baseBehaviors.normal, TITLEBAR_BEHAVIOR.RESERVED,
        'base behaviors normal');
    check(baseBehaviors.tiled, TITLEBAR_BEHAVIOR.RESERVED,
        'base behaviors tiled inherits normal');
    check(baseBehaviors.configurable, false,
        'base behaviors not configurable');
    check(baseBehaviors.override, false, 'base behaviors no override');
    mode.build(ctx);
    mode.apply(ctx);
    mode.open(ctx, false);
    mode.close(ctx, false);
    mode.destroy(ctx);
    checks++;
}

// Titlebar behavior resolution: every mode has a normal behavior and by
// default the same tiled behavior; only configurable modes switch to sliding.
{
    check(MAXIMIZED_TITLEBAR_MODES[0], 'inherit',
        'maximized titlebar mode inherit order');
    check(MAXIMIZED_TITLEBAR_MODES[1], 'sliding',
        'maximized titlebar mode sliding order');
    check(MAXIMIZED_TITLEBAR_MODES.length, 2,
        'maximized titlebar mode choice count');
    check(normalizeMaximizedTitlebarMode('inherit'), 'inherit',
        'normalize inherit');
    check(normalizeMaximizedTitlebarMode('sliding'), 'sliding',
        'normalize sliding');
    check(normalizeMaximizedTitlebarMode('bogus'), 'inherit',
        'normalize unknown');
    check(normalizeMaximizedTitlebarMode(undefined), 'inherit',
        'normalize missing');

    const empty = resolveTitlebarBehaviors(null, 'sliding');
    check(empty.mode, 'sliding', 'empty policy mode');
    check(empty.normal, TITLEBAR_BEHAVIOR.RESERVED, 'empty policy normal');
    check(empty.tiled, TITLEBAR_BEHAVIOR.RESERVED,
        'empty policy tiled inherits normal');
    check(empty.configurable, false, 'empty policy not configurable');
    check(empty.override, false, 'empty policy no override');

    const configurable = {
        normalTitlebarBehavior: TITLEBAR_BEHAVIOR.RESERVED,
        tiledTitlebarBehavior: 'configurable',
    };
    const inherited = resolveTitlebarBehaviors(configurable, 'inherit');
    check(inherited.mode, 'inherit', 'configurable inherit mode');
    check(inherited.normal, TITLEBAR_BEHAVIOR.RESERVED,
        'configurable inherit normal');
    check(inherited.tiled, TITLEBAR_BEHAVIOR.RESERVED,
        'configurable inherit tiled stays normal');
    check(inherited.configurable, true, 'configurable flag');
    check(inherited.override, false, 'configurable inherit no override');

    const overridden = resolveTitlebarBehaviors(configurable, 'sliding');
    check(overridden.mode, 'sliding', 'configurable sliding mode');
    check(overridden.normal, TITLEBAR_BEHAVIOR.RESERVED,
        'configurable sliding normal');
    check(overridden.tiled, TITLEBAR_BEHAVIOR.SLIDING,
        'configurable sliding tiled behavior');
    check(overridden.configurable, true, 'configurable sliding flag');
    check(overridden.override, true, 'configurable sliding override');

    for (const normal of [TITLEBAR_BEHAVIOR.SLIDING,
        TITLEBAR_BEHAVIOR.CAPSULE, TITLEBAR_BEHAVIOR.OVERLAY,
        TITLEBAR_BEHAVIOR.COMPACT_OVERLAY]) {
        const fixed = resolveTitlebarBehaviors({
            normalTitlebarBehavior: normal,
            tiledTitlebarBehavior: 'inherit',
        }, 'sliding');
        check(fixed.mode, 'sliding', `${normal} fixed mode`);
        check(fixed.normal, normal, `${normal} fixed normal`);
        check(fixed.tiled, normal, `${normal} fixed tiled equals normal`);
        check(fixed.configurable, false, `${normal} fixed not configurable`);
        check(fixed.override, false, `${normal} fixed no override`);
    }
}

// Always mode defaults and reserved-strip geometry.
{
    check(AlwaysMode.id, 'always', 'always id');
    check(AlwaysMode.reserveStrip, true, 'always reserveStrip');
    check(AlwaysMode.barHeight({height: 37}), 37, 'always barHeight');
    const mode = AlwaysMode.create({});
    check(mode.id, 'always', 'always instance id');
    check(mode.reserveStrip, true, 'always instance reserveStrip');
    check(mode.barHeight({height: 31}), 31, 'always instance barHeight');
    check(mode.titlebarBehaviors('inherit').normal,
        TITLEBAR_BEHAVIOR.RESERVED, 'always normal titlebar behavior');
    check(mode.titlebarBehaviors('inherit').tiled,
        TITLEBAR_BEHAVIOR.RESERVED, 'always inherit tiled behavior');
    check(mode.titlebarBehaviors('sliding').tiled,
        TITLEBAR_BEHAVIOR.SLIDING, 'always sliding tiled behavior');
    check(mode.titlebarBehaviors('sliding').override, true,
        'always sliding override');

    const reserved = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
    });
    check(reserved.x, 100, 'reserved x');
    check(reserved.y, 63, 'reserved y');
    check(reserved.width, 800, 'reserved width');
    check(reserved.height, 637, 'reserved height');
    check(reserved.reserveStrip, true, 'reserved reserveStrip');
    check(reserved.overlay, false, 'reserved overlay');

    const squareReserved = mode.geometry({
        rect: {x: 100, y: 24, width: 800, height: 600},
        height: 37,
        square: true,
    });
    check(squareReserved.y, -13, 'square client keeps the reserved strip');
    check(squareReserved.height, 637,
        'square frame includes the reserved titlebar strip');
    check(squareReserved.reserveStrip, true,
        'always mode reserves the titlebar strip on a square client');

    // A tiled client already sits below the reserved strip inside T, so the
    // frame geometry returns the unexpanded target rectangle.
    const tiledTarget = mode.geometry({
        rect: {x: 0, y: 32 + 37, width: 640, height: 768 - 37},
        height: 37,
        square: true,
        tileState: 'left',
    });
    check(tiledTarget.x, 0, 'tiled always frame x stays in target');
    check(tiledTarget.y, 32, 'tiled always frame y stays in target');
    check(tiledTarget.width, 640, 'tiled always frame width stays in target');
    check(tiledTarget.height, 768,
        'tiled always frame height stays in target');

    const tiledSliding = mode.geometry({
        rect: {x: 0, y: 32, width: 640, height: 768},
        height: 37,
        square: true,
        tileState: 'left',
        tiledTitlebarOverride: true,
        reserveStripForTiled: false,
    });
    check(tiledSliding.x, 0, 'tiled sliding always frame x stays in T');
    check(tiledSliding.y, 32, 'tiled sliding always frame y stays in T');
    check(tiledSliding.width, 640,
        'tiled sliding always frame width stays in T');
    check(tiledSliding.height, 768,
        'tiled sliding always frame height stays in T');
    check(tiledSliding.reserveStrip, false,
        'tiled sliding always does not reserve a strip');
    check(tiledSliding.overlay, false,
        'tiled sliding always stays inside the target');

    const overlay = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
        overlay: true,
    });
    check(overlay.y, 100, 'overlay y');
    check(overlay.height, 37, 'overlay height');
    check(overlay.overlay, true, 'overlay flag');
    check(overlay.reserveStrip, false, 'overlay reserveStrip false');

    const overlayBar = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
        titlebarOverlayActive: true,
    });
    check(overlayBar.y, 100, 'full overlay y');
    check(overlayBar.height, 600, 'full overlay height');
    check(overlayBar.titlebarOverlayActive, true, 'full overlay flag');

    const hoverView = {
        actor: {clip_to_allocation: false},
        titlebar: {translation_y: -18, opacity: 120},
        partitionBg: {translation_y: -18},
    };
    mode.apply({view: hoverView,
        decision: {tiledTitlebarOverride: true}});
    check(hoverView.actor.clip_to_allocation, true,
        'always sliding override clips the frame');
    check(hoverView.titlebar.translation_y, -18,
        'always sliding override keeps titlebar animation offset');
    check(hoverView.titlebar.opacity, 255,
        'always sliding override keeps titlebar opacity');
    check(hoverView.partitionBg.translation_y, -18,
        'always sliding override keeps partition animation offset');
    mode.apply({view: hoverView,
        decision: {tiledTitlebarOverride: false}});
    check(hoverView.actor.clip_to_allocation, false,
        'always reserved clears frame clip');
    check(hoverView.titlebar.translation_y, 0,
        'always reserved resets titlebar offset');
    check(hoverView.partitionBg.translation_y, 0,
        'always reserved resets partition offset');
}

// Border mode: fixed 16 px reserved strip, only the drag dots visible.
{
    check(BorderMode.id, 'border', 'border id');
    check(BorderMode.reserveStrip, true, 'border reserveStrip');
    check(BorderMode.barHeight({height: 37}), 16, 'border fixed barHeight');
    const mode = BorderMode.create({});
    check(mode.id, 'border', 'border instance id');
    check(mode.reserveStrip, true, 'border instance reserveStrip');
    check(mode.barHeight({height: 37}), 16, 'border instance barHeight');
    check(mode.pillName(), 'cluster', 'border pill name');
    check(mode.titlebarBehaviors('inherit').normal,
        TITLEBAR_BEHAVIOR.RESERVED, 'border normal titlebar behavior');
    check(mode.titlebarBehaviors('inherit').tiled,
        TITLEBAR_BEHAVIOR.RESERVED, 'border inherit tiled behavior');
    check(mode.titlebarBehaviors('sliding').tiled,
        TITLEBAR_BEHAVIOR.SLIDING, 'border sliding tiled behavior');
    check(mode.titlebarBehaviors('sliding').override, true,
        'border sliding override');

    const reserved = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 16,
    });
    check(reserved.y, 84, 'border reserved y');
    check(reserved.height, 616, 'border reserved height');
    check(reserved.reserveStrip, true, 'border reserved reserveStrip');
    check(reserved.overlay, false, 'border reserved overlay');

    const squareReserved = mode.geometry({
        rect: {x: 100, y: 24, width: 800, height: 600},
        height: 16,
        square: true,
    });
    check(squareReserved.y, 8, 'square client keeps the slim border strip');
    check(squareReserved.height, 616,
        'square border frame includes the reserved strip');

    const tiledTarget = mode.geometry({
        rect: {x: 0, y: 32 + 16, width: 640, height: 768 - 16},
        height: 16,
        square: true,
        tileState: 'left',
    });
    check(tiledTarget.x, 0, 'tiled border frame x stays in target');
    check(tiledTarget.y, 32, 'tiled border frame y stays in target');
    check(tiledTarget.width, 640, 'tiled border frame width stays in target');
    check(tiledTarget.height, 768, 'tiled border frame height stays in target');

    const tiledSliding = mode.geometry({
        rect: {x: 0, y: 32, width: 640, height: 768},
        height: 16,
        square: true,
        tileState: 'left',
        tiledTitlebarOverride: true,
        reserveStripForTiled: false,
    });
    check(tiledSliding.x, 0, 'tiled sliding border frame x stays in T');
    check(tiledSliding.y, 32, 'tiled sliding border frame y stays in T');
    check(tiledSliding.width, 640,
        'tiled sliding border frame width stays in T');
    check(tiledSliding.height, 768,
        'tiled sliding border frame height stays in T');
    check(tiledSliding.reserveStrip, false,
        'tiled sliding border does not reserve a strip');
    check(tiledSliding.overlay, false,
        'tiled sliding border stays inside the target');

    const overlay = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 16,
        overlay: true,
    });
    check(overlay.y, 100, 'border overlay y');
    check(overlay.height, 16, 'border overlay height');
    check(overlay.overlay, true, 'border overlay flag');

    const buttons = new Map([['close', {visible: true}]]);
    const view = {
        actor: {clip_to_allocation: true},
        titlebar: {translation_y: 4, opacity: 128},
        partitionBg: {translation_y: 4},
        startBox: {visible: true},
        endBox: {visible: true},
        dragBox: {visible: false},
        icon: {visible: true},
        title: {visible: true},
        buttons,
        dragDots: {visible: false},
        scaled: 0,
        sizeDragDots(scale) {
            this.scaled = scale;
        },
    };
    mode.apply({view, scale: 2});
    check(view.actor.clip_to_allocation, false, 'border clears clip');
    check(view.titlebar.translation_y, 0, 'border resets titlebar y');
    check(view.titlebar.opacity, 255, 'border resets titlebar opacity');
    check(view.partitionBg.translation_y, 0, 'border resets partition y');
    check(view.startBox.visible, false, 'border hides start box');
    check(view.endBox.visible, false, 'border hides end box');
    check(view.dragBox.visible, true, 'border shows drag box');
    check(view.icon.visible, false, 'border hides icon');
    check(view.title.visible, false, 'border hides title');
    check(buttons.get('close').visible, false, 'border hides controls');
    check(view.dragDots.visible, true, 'border shows dots');
    check(view.scaled, 2, 'border sizes dots at scale');
    view.actor.clip_to_allocation = false;
    view.titlebar.translation_y = -12;
    view.partitionBg.translation_y = -12;
    mode.apply({view, scale: 2, decision: {tiledTitlebarOverride: true}});
    check(view.actor.clip_to_allocation, true,
        'border sliding override clips the frame');
    check(view.titlebar.translation_y, -12,
        'border sliding override keeps titlebar animation offset');
    check(view.partitionBg.translation_y, -12,
        'border sliding override keeps partition animation offset');
    check(view.dragDots.visible, true,
        'border sliding override keeps the drag dots');
    mode.build({view, scale: 2});
    mode.open({view, scale: 2}, false);
    mode.close({view, scale: 2}, true);
    mode.destroy({view, scale: 2});
    checks++;
}

// Sliding mode: no reserved strip, top-edge trigger, slide clip and motion,
// and a tiled frame that must not expand its outline outside the target.
{
    check(SlidingMode.id, 'sliding', 'sliding id');
    check(SlidingMode.reserveStrip, false, 'sliding reserveStrip');
    check(SlidingMode.barHeight({height: 37}), 37, 'sliding barHeight');
    const mode = SlidingMode.create({});
    check(mode.id, 'sliding', 'sliding instance id');
    check(mode.reserveStrip, false, 'sliding instance reserveStrip');
    check(mode.transitionState().slidingOpen, false, 'sliding starts closed');
    check(mode.titlebarBehaviors('inherit').normal,
        TITLEBAR_BEHAVIOR.SLIDING, 'sliding normal titlebar behavior');
    check(mode.titlebarBehaviors('sliding').tiled,
        TITLEBAR_BEHAVIOR.SLIDING, 'sliding tiled behavior ignores override');
    check(mode.titlebarBehaviors('sliding').override, false,
        'sliding ignores the maximized titlebar setting');

    const closed = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
        borderWidth: 3,
    });
    const tiled = mode.geometry({
        rect: {x: 0, y: 32, width: 640, height: 768},
        height: 37,
        borderWidth: 1,
        tileState: 'left',
        square: true,
    });
    check(tiled.x, 0, 'tiled sliding frame x is not expanded');
    check(tiled.y, 32, 'tiled sliding frame y is not expanded');
    check(tiled.width, 640, 'tiled sliding frame width is not expanded');
    check(tiled.height, 768, 'tiled sliding frame height is not expanded');
    check(tiled.reserveStrip, false, 'tiled sliding keeps no reserved strip');
    check(closed.x, 97, 'sliding closed x');
    check(closed.y, 97, 'sliding closed y');
    check(closed.width, 806, 'sliding closed width');
    check(closed.height, 606, 'sliding closed height');
    check(closed.reserveStrip, false, 'sliding closed reserveStrip');
    check(closed.overlay, false, 'sliding closed overlay');

    const open = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
        overlay: true,
    });
    check(open.x, 100, 'sliding open x');
    check(open.y, 100, 'sliding open y');
    check(open.width, 800, 'sliding open width');
    check(open.height, 37, 'sliding open height');
    check(open.overlay, true, 'sliding open overlay flag');
    check(open.reserveStrip, false, 'sliding open reserveStrip');

    const overlayBar = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
        titlebarOverlayActive: true,
    });
    check(overlayBar.y, 100, 'sliding full overlay y');
    check(overlayBar.height, 600, 'sliding full overlay height');
    check(overlayBar.titlebarOverlayActive, true,
        'sliding full overlay flag');
}

// Sliding mode pointer trigger, animation and cleanup.
{
    let overlayClass = null;
    let relayouts = 0;
    const easings = [];
    const actor = {
        clip_to_allocation: false,
        width: 806,
        height: 606,
    };
    const view = {
        actor,
        clientActor: {get_resource_scale: () => 1},
        titlebar: {
            visible: false,
            translation_y: 0,
            ease(params) {
                easings.push(params);
            },
        },
        partitionBg: {translation_y: 0, ease() {}},
        setOverlayClass(value) {
            overlayClass = value;
        },
    };
    const win = {
        get_id: () => 7,
        get_frame_rect: () => ({x: 100, y: 100, width: 800, height: 600}),
    };
    let animationsEnabled = false;
    const ctx = {
        view,
        win,
        scale: 2,
        height: 37,
        destroyed: false,
        closing: false,
        dragging: false,
        titlebarHidden: false,
        squareState: false,
        radii: [12, 12, 12, 12],
        animationMode: {EASE_OUT_QUAD: 2, EASE_IN_QUAD: 1},
        get animationsEnabled() {
            return animationsEnabled;
        },
        get decision() {
            return {titlebarOverlayActive: false};
        },
        relayout(force) {
            relayouts++;
            this.lastForce = force;
        },
    };
    const mode = SlidingMode.create(ctx);
    mode.build(ctx);
    check(actor.clip_to_allocation, true, 'sliding build clips frame');
    check(overlayClass, false, 'sliding build clears overlay class');
    mode.apply(ctx);
    check(view.titlebar.visible, false, 'sliding apply hides closed bar');

    check(mode.onPointer(ctx, 500, 102), true, 'sliding consumes pointer');
    check(mode.transitionState().slidingOpen, true, 'sliding top edge opens');
    mode.apply(ctx);
    check(view.titlebar.visible, true, 'sliding apply shows open bar');
    check(relayouts, 1, 'sliding open forces relayout');
    check(ctx.lastForce, true, 'sliding relayout clears log key');
    check(easings.length, 0, 'reduced motion opens without easing');

    animationsEnabled = true;
    view.titlebar.visible = false;
    mode.apply(ctx);
    check(view.titlebar.visible, true, 'sliding open stays visible');
    check(mode.onPointer(ctx, 500, 500), true, 'sliding consumes leave');
    check(mode.transitionState().slideClosing, true,
        'sliding leave starts close animation');
    check(easings.at(-1).duration, 120, 'sliding close duration');
    check(easings.at(-1).mode, 1, 'sliding close easing');
    easings.at(-1).onComplete();
    mode.apply(ctx);
    check(mode.transitionState().slideClosing, false,
        'sliding close animation completes');
    check(view.titlebar.translation_y, 0, 'sliding close resets translation');

    mode.destroy(ctx);
    check(actor.clip_to_allocation, false, 'sliding destroy clears clip');
    check(mode.onPointer(ctx, 500, 102), true,
        'destroyed sliding still consumes pointer');
    check(mode.transitionState().slidingOpen, false,
        'destroyed sliding stays closed');
    mode.build({view, scale: 2});
    mode.open(ctx);
    mode.close(ctx, true);
    mode.destroy({view, scale: 2});
    checks++;
}

// Capsule mode: no reserved strip, compact outline, two floating pills.
{
    check(CapsuleMode.id, 'capsule', 'capsule id');
    check(CapsuleMode.reserveStrip, false, 'capsule reserveStrip');
    check(CapsuleMode.barHeight({height: 37}), 37, 'capsule barHeight');
    const mode = CapsuleMode.create({});
    check(mode.id, 'capsule', 'capsule instance id');
    check(mode.reserveStrip, false, 'capsule instance reserveStrip');
    check(mode.pillName(), 'capsule', 'capsule pill name');
    check(mode.transitionState().capsuleOpen, false, 'capsule starts closed');
    check(mode.titlebarBehaviors('sliding').normal,
        TITLEBAR_BEHAVIOR.CAPSULE, 'capsule normal titlebar behavior');
    check(mode.titlebarBehaviors('sliding').tiled,
        TITLEBAR_BEHAVIOR.CAPSULE,
        'capsule tiled behavior ignores the setting');
    check(mode.titlebarBehaviors('sliding').override, false,
        'capsule ignores the maximized titlebar setting');

    const closed = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
        borderWidth: 3,
    });
    const tiled = mode.geometry({
        rect: {x: 0, y: 32, width: 640, height: 768},
        height: 37,
        borderWidth: 1,
        tileState: 'left',
        square: true,
    });
    check(tiled.x, 0, 'tiled capsule frame x is not expanded');
    check(tiled.y, 32, 'tiled capsule frame y is not expanded');
    check(tiled.width, 640, 'tiled capsule frame width is not expanded');
    check(tiled.height, 768, 'tiled capsule frame height is not expanded');
    check(tiled.reserveStrip, false, 'tiled capsule keeps no reserved strip');
    check(closed.x, 97, 'capsule compact x');
    check(closed.y, 97, 'capsule compact y');
    check(closed.width, 806, 'capsule compact width');
    check(closed.height, 606, 'capsule compact height');
    check(closed.reserveStrip, false, 'capsule compact reserveStrip');
    check(closed.overlay, false, 'capsule compact overlay');

    const overlayBar = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
        titlebarOverlayActive: true,
    });
    check(overlayBar.y, 100, 'capsule overlay y');
    check(overlayBar.height, 600, 'capsule overlay height');
    check(overlayBar.titlebarOverlayActive, true,
        'capsule overlay flag');

    const buttons = new Map([['close', {
        visible: true,
        get_preferred_width: () => [0, 20],
        get_preferred_height: () => [0, 20],
    }]]);
    const easeCalls = [];
    const sized = () => ({
        visible: false, opacity: 255, x: 0, y: 0, width: 0, height: 0,
        remove_transition() {},
        ease(params) {
            easeCalls.push(params);
        },
        set_position(x, y) {
            this.x = x;
            this.y = y;
        },
        set_size(w, h) {
            this.width = w;
            this.height = h;
        },
    });
    const view = {
        actor: {
            clip_to_allocation: true,
            x: 99,
            y: 99,
            get_transformed_position: () => [99, 99],
        },
        titlebar: sized(),
        startBox: {visible: true, get_children: () => []},
        endBox: {visible: true, get_children: () => []},
        dragBox: {visible: true},
        capsuleLayer: {visible: false},
        titlePill: sized(),
        controlsPill: sized(),
        capsuleText: {visible: false},
        appLabel: {visible: false, text: 'Probe',
            get_preferred_width: () => [0, 60],
            get_preferred_height: () => [0, 14]},
        icon: {visible: true, get_preferred_width: () => [0, 16],
            get_preferred_height: () => [0, 16]},
        title: {visible: true, get_preferred_width: () => [0, 80],
            get_preferred_height: () => [0, 18]},
        buttons,
        dragDots: {visible: true},
    };
    const win = {
        get_id: () => 7,
        get_frame_rect: () => ({x: 100, y: 100, width: 800, height: 600}),
    };
    let animationsEnabled = false;
    let relayouts = 0;
    let restacks = 0;
    const ctx = {
        view,
        win,
        scale: 1,
        height: 37,
        destroyed: false,
        closing: false,
        dragging: false,
        titlebarHidden: false,
        borderWidth: 1,
        themeScale: 1,
        rtl: false,
        animationMode: {EASE_OUT_QUAD: 2, EASE_IN_QUAD: 1},
        style: {themeStyle: {}},
        decision: {floatingBar: true, titlebarOverlayActive: false},
        applyTitlebarStyle() {},
        get animationsEnabled() {
            return animationsEnabled;
        },
        relayout(force) {
            relayouts++;
            this.lastForce = force;
            mode.layoutTitlebar(this, {
                width: 800, height: 600, titlebarHidden: false,
            });
        },
        restack() {
            restacks++;
        },
    };
    mode.apply(ctx);
    check(view.actor.clip_to_allocation, false, 'capsule clears clip');
    check(view.startBox.visible, false, 'capsule hides start box');
    check(view.endBox.visible, false, 'capsule hides end box');
    check(view.dragBox.visible, false, 'capsule hides drag box');
    check(view.capsuleLayer.visible, true, 'capsule shows layer');
    check(view.titlePill.visible, true, 'capsule shows title pill');
    check(view.controlsPill.visible, true, 'capsule shows controls pill');
    check(view.capsuleText.visible, true, 'capsule shows text stack');
    check(view.appLabel.visible, true, 'capsule shows app label');

    check(mode.onPointer(ctx, 500, 102), true, 'capsule consumes pointer');
    check(mode.transitionState().capsuleOpen, true,
        'capsule top edge opens');
    check(relayouts, 1, 'capsule open forces relayout');
    check(ctx.lastForce, true, 'capsule relayout clears log key');
    check(restacks, 1, 'capsule open restacks');
    check(view.titlebar.visible, true, 'capsule open shows titlebar');
    check(view.titlePill.width > 0, true, 'capsule title pill has width');
    check(view.controlsPill.width > 0, true,
        'capsule controls pill has width');
    check(view.titlePill.x + view.titlePill.width <=
        view.controlsPill.x, true, 'capsule pills do not overlap');

    const pillX = Math.round(view.actor.x + view.titlebar.x +
        view.controlsPill.x + view.controlsPill.width / 2);
    const pillTop = view.actor.y + view.titlebar.y +
        view.controlsPill.y;
    const pillY = Math.round(pillTop + view.controlsPill.height / 2);
    check(mode.onPointer(ctx, pillX, pillTop - 1), true,
        'capsule consumes pointer in the top gap');
    check(mode.transitionState().capsuleOpen, true,
        'capsule stays open across the top gap');
    check(mode.transitionState().capsuleClosing, false,
        'capsule does not start closing in the top gap');
    check(mode.onPointer(ctx, pillX, pillY), true,
        'capsule consumes pointer over the controls pill');
    check(mode.transitionState().capsuleOpen, true,
        'capsule stays open over the controls pill');

    animationsEnabled = true;
    check(mode.onPointer(ctx, 500, 500), true, 'capsule consumes leave');
    check(mode.transitionState().capsuleClosing, true,
        'capsule leave starts fade');
    check(easeCalls.at(-1).duration, 120, 'capsule close duration');
    check(easeCalls.at(-1).mode, 1, 'capsule close easing');
    easeCalls.at(-1).onComplete();
    check(mode.transitionState().capsuleClosing, false,
        'capsule fade completes');
    check(view.titlebar.visible, false, 'capsule close hides titlebar');

    mode.destroy(ctx);
    check(mode.onPointer(ctx, 500, 102), true,
        'destroyed capsule still consumes pointer');
    check(mode.transitionState().capsuleOpen, false,
        'destroyed capsule stays closed');
    mode.build({view: {actor: {clip_to_allocation: true}}});
    mode.open(ctx);
    mode.close(ctx, true);
    mode.destroy({view: {}});
    checks++;
}

// Hover-transparent mode: full-client transparent overlay with hover fade.
{
    check(HoverTransparentMode.id, 'hover-transparent',
        'hover-transparent id');
    check(HoverTransparentMode.reserveStrip, false,
        'hover-transparent reserveStrip');
    const mode = HoverTransparentMode.create({});
    check(mode.id, 'hover-transparent',
        'hover-transparent instance id');
    check(mode.reserveStrip, false,
        'hover-transparent instance reserveStrip');
    check(mode.titlebarBehaviors('sliding').normal,
        TITLEBAR_BEHAVIOR.OVERLAY,
        'hover-transparent normal titlebar behavior');
    check(mode.titlebarBehaviors('sliding').tiled,
        TITLEBAR_BEHAVIOR.OVERLAY,
        'hover-transparent tiled behavior ignores the setting');
    check(mode.titlebarBehaviors('sliding').override, false,
        'hover-transparent ignores the maximized titlebar setting');

    const geometry = mode.geometry({
        rect: {x: 100, y: 100, width: 800, height: 600},
        height: 37,
        titlebarOverlayActive: true,
        overlay: true,
    });
    check(geometry.x, 100, 'hover-transparent geometry x');
    check(geometry.y, 100, 'hover-transparent geometry y');
    check(geometry.width, 800, 'hover-transparent geometry width');
    check(geometry.height, 600, 'hover-transparent geometry height');
    check(geometry.reserveStrip, false,
        'hover-transparent geometry reserveStrip');
    check(geometry.overlay, false, 'hover-transparent geometry overlay');
    check(geometry.titlebarOverlayActive, true,
        'hover-transparent geometry titlebarOverlayActive');

    const titlebar = {
        visible: true,
        opacity: 255,
        x: -1,
        y: -1,
        width: 0,
        height: 0,
        removed: 0,
        easeCalls: [],
        remove_transition(name) {
            if (name === 'opacity')
                this.removed++;
        },
        ease(params) {
            this.easeCalls.push(params);
        },
        set_position(x, y) {
            this.x = x;
            this.y = y;
        },
        set_size(w, h) {
            this.width = w;
            this.height = h;
        },
    };
    const actor = {
        clip_to_allocation: true,
        x: 100,
        y: 100,
        get_transformed_position: () => [100, 100],
    };
    const view = {
        actor,
        titlebar,
        setBorderClass() {},
        setOverlayClass() {},
    };
    const win = {
        get_id: () => 7,
        get_frame_rect: () => ({x: 100, y: 100, width: 800, height: 600}),
    };
    let animationsEnabled = false;
    let relayouts = 0;
    let restacks = 0;
    let overlayClass = null;
    view.setOverlayClass = value => {
        overlayClass = value;
    };
    const ctx = {
        view,
        win,
        scale: 1,
        height: 37,
        destroyed: false,
        closing: false,
        dragging: false,
        titlebarHidden: false,
        animationMode: {EASE_OUT_QUAD: 2, EASE_IN_QUAD: 1},
        decision: {titlebarOverlayActive: true},
        get animationsEnabled() {
            return animationsEnabled;
        },
        relayout(force) {
            relayouts++;
            this.lastForce = force;
            mode.layoutTitlebar(this, {
                width: 800, height: 600, titlebarHidden: false,
            });
        },
        restack() {
            restacks++;
        },
    };
    mode.build(ctx);
    check(actor.clip_to_allocation, false, 'hover-transparent clears clip');
    check(overlayClass, false, 'hover-transparent clears overlay class');
    mode.apply(ctx);
    check(titlebar.visible, false, 'hover-transparent starts hidden');

    check(mode.onPointer(ctx, 500, 104), true,
        'hover-transparent consumes pointer below the trigger');
    check(titlebar.visible, false,
        'hover-transparent ignores the area below its 4 px trigger');
    check(relayouts, 0,
        'hover-transparent below-trigger pointer does not relayout');

    check(mode.onPointer(ctx, 500, 102), true,
        'hover-transparent consumes pointer');
    check(titlebar.visible, true, 'hover-transparent top edge opens');
    check(titlebar.x, 0, 'hover-transparent titlebar x');
    check(titlebar.y, 0, 'hover-transparent titlebar y');
    check(titlebar.width, 800, 'hover-transparent titlebar width');
    check(titlebar.height, 37, 'hover-transparent titlebar height');
    check(relayouts, 1, 'hover-transparent open forces relayout');
    check(ctx.lastForce, true, 'hover-transparent relayout clears log key');
    check(restacks, 1, 'hover-transparent open restacks');
    check(titlebar.easeCalls.length, 0,
        'reduced motion opens transparent bar without easing');

    animationsEnabled = true;
    check(mode.onPointer(ctx, 500, 500), true,
        'hover-transparent consumes leave');
    check(titlebar.easeCalls.at(-1).duration, 120,
        'hover-transparent close duration');
    check(titlebar.easeCalls.at(-1).mode, 1,
        'hover-transparent close easing');
    titlebar.easeCalls.at(-1).onComplete();
    check(titlebar.visible, false,
        'hover-transparent close hides titlebar');

    mode.destroy(ctx);
    check(mode.onPointer(ctx, 500, 102), true,
        'destroyed hover-transparent still consumes pointer');
    mode.build({view: {actor: {clip_to_allocation: true}}});
    mode.open(ctx);
    mode.close(ctx, true);
    mode.destroy({view: {}});
    checks++;
}

// Hover-transparent mode with auto-hide off keeps the bar over the content.
{
    const mode = HoverTransparentMode.create({});
    const titlebar = {
        visible: false,
        opacity: 0,
        x: -1,
        y: -1,
        width: 0,
        height: 0,
        easeCalls: [],
        remove_transition() {},
        ease(params) {
            this.easeCalls.push(params);
        },
        set_position(x, y) {
            this.x = x;
            this.y = y;
        },
        set_size(w, h) {
            this.width = w;
            this.height = h;
        },
    };
    const view = {
        actor: {clip_to_allocation: true, x: 100, y: 100},
        titlebar,
        setBorderClass() {},
        setOverlayClass() {},
    };
    const win = {
        get_id: () => 8,
        get_frame_rect: () => ({x: 100, y: 100, width: 800, height: 600}),
    };
    let relayouts = 0;
    const ctx = {
        view,
        win,
        scale: 1,
        height: 37,
        destroyed: false,
        closing: false,
        dragging: false,
        titlebarHidden: false,
        config: {autoHide: false},
        animationsEnabled: true,
        animationMode: {EASE_OUT_QUAD: 2, EASE_IN_QUAD: 1},
        decision: {titlebarOverlayActive: true},
        relayout() {
            relayouts++;
        },
        restack() {},
    };
    mode.build(ctx);
    mode.apply(ctx);
    check(titlebar.visible, true,
        'transparent without auto-hide starts visible');
    check(titlebar.opacity, 255,
        'transparent without auto-hide keeps full opacity');
    titlebar.visible = false;
    mode.layoutTitlebar(ctx, {width: 800, height: 600, titlebarHidden: false});
    check(titlebar.visible, true,
        'layout keeps the non-auto-hide titlebar visible');
    check(mode.onPointer(ctx, 500, 500), true,
        'non-auto-hide transparent still consumes pointer');
    check(titlebar.visible, true,
        'pointer away does not hide the non-auto-hide titlebar');
    check(relayouts, 0,
        'non-auto-hide pointer does not relayout');
    check(titlebar.easeCalls.length, 0,
        'non-auto-hide pointer does not fade');
    ctx.titlebarHidden = true;
    mode.apply(ctx);
    check(titlebar.visible, false,
        'non-auto-hide still hides when the frame reports the titlebar hidden');
    ctx.titlebarHidden = false;
    mode.layoutTitlebar(ctx, {width: 800, height: 600, titlebarHidden: false});
    check(titlebar.visible, true,
        'non-auto-hide titlebar returns after restore');
    mode.destroy(ctx);
    checks++;
}

// Registry lookup and fallback to always.
{
    const always = getMode('always');
    check(always.id, 'always', 'default registered always');
    check(getMode('border').id, 'border', 'registered border');
    check(getMode('sliding').id, 'sliding', 'registered sliding');
    check(getMode('capsule').id, 'capsule', 'registered capsule');
    check(getMode('hover-transparent').id, 'hover-transparent',
        'registered hover-transparent');
    check(getMode('compact-overlay').id, 'compact-overlay',
        'registered compact-overlay');
    check(getMode('missing-mode').id, 'always', 'unknown fallback');
    check(getMode(undefined).id, 'always', 'undefined fallback');
    for (const name of ['border', 'sliding', 'capsule', 'hoverTransparent',
        'floating', 'compact', 'hoverPoll', 'overlayFromTransition']) {
        check(AlwaysMode.policy[name], false, `always policy ${name}`);
    }
    check(AlwaysMode.policy.reserveStrip, true,
        'always policy reserveStrip');
    check(AlwaysMode.policy.normalTitlebarBehavior,
        TITLEBAR_BEHAVIOR.RESERVED, 'always policy normal behavior');
    check(AlwaysMode.policy.tiledTitlebarBehavior, 'configurable',
        'always policy tiled behavior');
    check(BorderMode.policy.border && !BorderMode.policy.sliding &&
        !BorderMode.policy.compact && BorderMode.policy.reserveStrip,
        true, 'border policy flags');
    check(BorderMode.policy.normalTitlebarBehavior,
        TITLEBAR_BEHAVIOR.RESERVED, 'border policy normal behavior');
    check(BorderMode.policy.tiledTitlebarBehavior, 'configurable',
        'border policy tiled behavior');
    check(SlidingMode.policy.sliding && SlidingMode.policy.compact &&
        SlidingMode.policy.hoverPoll &&
        SlidingMode.policy.overlayFromTransition &&
        !SlidingMode.policy.reserveStrip, true,
        'sliding policy flags');
    check(SlidingMode.policy.normalTitlebarBehavior,
        TITLEBAR_BEHAVIOR.SLIDING, 'sliding policy normal behavior');
    check(SlidingMode.policy.tiledTitlebarBehavior, 'inherit',
        'sliding policy tiled behavior');
    check(CapsuleMode.policy.capsule && CapsuleMode.policy.floating &&
        CapsuleMode.policy.compact && CapsuleMode.policy.hoverPoll &&
        !CapsuleMode.policy.overlayFromTransition &&
        !CapsuleMode.policy.reserveStrip, true,
        'capsule policy flags');
    check(CapsuleMode.policy.normalTitlebarBehavior,
        TITLEBAR_BEHAVIOR.CAPSULE, 'capsule policy normal behavior');
    check(CapsuleMode.policy.tiledTitlebarBehavior, 'inherit',
        'capsule policy tiled behavior');
    check(HoverTransparentMode.policy.hoverTransparent &&
        HoverTransparentMode.policy.hoverPoll &&
        !HoverTransparentMode.policy.reserveStrip, true,
        'hover-transparent policy flags');
    check(HoverTransparentMode.policy.normalTitlebarBehavior,
        TITLEBAR_BEHAVIOR.OVERLAY,
        'hover-transparent policy normal behavior');
    check(HoverTransparentMode.policy.tiledTitlebarBehavior, 'inherit',
        'hover-transparent policy tiled behavior');
    check(CompactOverlayMode.id, 'compact-overlay', 'compact-overlay id');
    check(CompactOverlayMode.reserveStrip, false,
        'compact-overlay reserveStrip');
    check(CompactOverlayMode.barHeight({height: 37}), 16,
        'compact-overlay fixed barHeight');
    check(CompactOverlayMode.policy.hoverTransparent &&
        CompactOverlayMode.policy.border &&
        !CompactOverlayMode.policy.reserveStrip, true,
        'compact-overlay policy flags');
    check(CompactOverlayMode.policy.normalTitlebarBehavior,
        TITLEBAR_BEHAVIOR.COMPACT_OVERLAY,
        'compact-overlay policy normal behavior');
    check(CompactOverlayMode.policy.tiledTitlebarBehavior, 'inherit',
        'compact-overlay policy tiled behavior');

    for (const modeName of CHROME_MODES) {
        const policy = modePolicyFor(modeName);
        const inherited = modeTitlebarBehaviorsFor(modeName, 'inherit');
        check(inherited.normal, policy.normalTitlebarBehavior,
            `${modeName} registry normal behavior`);
        check(inherited.tiled, policy.normalTitlebarBehavior,
            `${modeName} registry inherit tiled equals normal`);
        check(inherited.override, false,
            `${modeName} registry inherit has no override`);
        const sliding = modeTitlebarBehaviorsFor(modeName, 'sliding');
        const configurable =
            policy.tiledTitlebarBehavior === 'configurable';
        check(sliding.normal, policy.normalTitlebarBehavior,
            `${modeName} registry sliding normal behavior`);
        check(sliding.tiled, configurable
            ? TITLEBAR_BEHAVIOR.SLIDING : policy.normalTitlebarBehavior,
        `${modeName} registry sliding tiled behavior`);
        check(sliding.override, configurable,
            `${modeName} registry sliding override flag`);
        check(sliding.configurable, configurable,
            `${modeName} registry configurable flag`);
    }
    check(modeTitlebarBehaviorsFor('missing-mode', 'sliding').override, true,
        'missing mode falls back to configurable always');
    {
        const compactMode = CompactOverlayMode.create({});
        check(compactMode.titlebarBehaviors('sliding').tiled,
            TITLEBAR_BEHAVIOR.COMPACT_OVERLAY,
            'compact-overlay ignores the maximized titlebar setting');
        check(compactMode.titlebarBehaviors('sliding').override, false,
            'compact-overlay has no sliding override');
    }
    {
        const mode = CompactOverlayMode.create({});
        const geometry = mode.geometry({
            rect: {x: 100, y: 100, width: 800, height: 600},
            height: 16,
            titlebarOverlayActive: true,
        });
        check(geometry.y, 100, 'compact-overlay geometry y');
        check(geometry.height, 600, 'compact-overlay geometry height');
        check(geometry.reserveStrip, false,
            'compact-overlay geometry reserveStrip');
        check(geometry.titlebarOverlayActive, true,
            'compact-overlay geometry overlay flag');
        const buttons = new Map([['close', {visible: true}]]);
        const titlebar = {visible: false, opacity: 0, translation_y: 4};
        const view = {
            actor: {clip_to_allocation: true},
            titlebar,
            partitionBg: {translation_y: 4},
            startBox: {visible: true},
            endBox: {visible: true},
            dragBox: {visible: false},
            icon: {visible: true},
            title: {visible: true},
            buttons,
            dragDots: {visible: false},
            sizeDragDots() {},
            setBorderClass() {},
            setOverlayClass() {},
        };
        const ctx = {
            view,
            scale: 1,
            height: 16,
            titlebarHidden: false,
            config: {autoHide: false},
        };
        mode.apply(ctx);
        check(view.startBox.visible, false,
            'compact-overlay hides the start box');
        check(view.endBox.visible, false,
            'compact-overlay hides the end box');
        check(view.dragBox.visible, true,
            'compact-overlay shows the drag box');
        check(view.icon.visible, false,
            'compact-overlay hides the icon');
        check(view.title.visible, false,
            'compact-overlay hides the title');
        check(buttons.get('close').visible, false,
            'compact-overlay hides window controls');
        check(view.dragDots.visible, true,
            'compact-overlay shows the drag dots');
        check(titlebar.visible, true,
            'compact-overlay keeps its titlebar visible');
        check(titlebar.opacity, 255,
            'compact-overlay resets titlebar opacity');
        mode.destroy(ctx);
    }
    check(AlwaysMode.create({}).policy, AlwaysMode.policy,
        'instance exposes static policy');

    class TestMode extends ChromeMode {
        static id = 'test-mode';
    }
    registerMode(TestMode);
    check(getMode('test-mode'), TestMode, 'registered lookup');
    check(getMode('test-mode').create({}).id, 'test-mode',
        'registered create');
}

console.log(`modes: ${checks} checks passed`);
