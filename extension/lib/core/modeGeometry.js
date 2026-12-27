// Shared frame-box geometry for chrome modes.
//
// Modes differ in bar height, whether they reserve a strip and whether the
// box expands to outline the client. The coordinate rules are identical, so
// they live here instead of being copied into every mode class.

export function borderWidthOf(state) {
    if (Number.isFinite(state?.borderWidth))
        return Math.max(1, state.borderWidth);
    const outline = Number.isFinite(state?.outlineWidth)
        ? state.outlineWidth : 1;
    const scale = Number.isFinite(state?.scale) ? state.scale : 1;
    return Math.max(1, Math.round(outline * scale));
}

/** An actor's transformed position in the stage, as [x, y]. */
export function actorStagePosition(actor) {
    const pos = actor?.get_transformed_position?.();
    if (Array.isArray(pos))
        return pos;
    return [pos?.x ?? 0, pos?.y ?? 0];
}

function barHeightOf(state, defaultBarHeight) {
    if (Number.isFinite(state?.height))
        return Math.max(0, state.height);
    if (Number.isFinite(state?.barHeight))
        return Math.max(0, state.barHeight);
    return Math.max(0, defaultBarHeight);
}

/**
 * Compute the frame actor rectangle from a client rectangle.
 *
 * @param {object} state mode geometry state
 * @param {object} options
 * @param {boolean} [options.border] expand around the client by the outline
 * @param {number} [options.defaultBarHeight] fallback bar height
 * @param {boolean} [options.overlayTitlebar] force full-client overlay mode
 * @returns {object} frame geometry consumed by Frame.layout
 */
export function frameBoxGeometry(state = {}, {
    border = false,
    defaultBarHeight = 0,
    overlayTitlebar = null,
} = {}) {
    const rect = state.rect ?? {x: 0, y: 0, width: 1, height: 1};
    const clientX = Number.isFinite(rect?.x) ? rect.x : 0;
    const clientY = Number.isFinite(rect?.y) ? rect.y : 0;
    const clientWidth = Math.max(1,
        Number.isFinite(rect?.width) ? rect.width : 1);
    const clientHeight = Math.max(1,
        Number.isFinite(rect?.height) ? rect.height : 1);
    const barHeight = barHeightOf(state, defaultBarHeight);
    const overlay = Boolean(overlayTitlebar ??
        (state.titlebarOverlayActive ?? state.windowFullActive));

    let x = clientX;
    let y = clientY;
    let width = clientWidth;
    let height = clientHeight;
    let overlayMode = false;
    let reserveStrip = false;

    if (overlay) {
        // The frame follows the whole client rect so the bar shows the
        // content underneath.
    } else if (state.overlay) {
        // No room above the client: draw the bar over the content.
        overlayMode = true;
        height = barHeight;
    } else if (border) {
        const outline = borderWidthOf(state);
        x = clientX - outline;
        y = clientY - outline;
        width = clientWidth + 2 * outline;
        height = clientHeight + 2 * outline;
    } else {
        reserveStrip = !state.square;
        y = clientY - barHeight;
        height = clientHeight + barHeight;
    }

    return {
        x,
        y,
        width,
        height,
        frame: {x, y, width, height},
        barHeight,
        overlay: overlayMode,
        reserveStrip,
        titlebarOverlayActive: overlay,
    };
}
