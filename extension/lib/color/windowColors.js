// Reading the colour of a window's content.
//
// The window actor is painted into an offscreen Clutter content (the same
// call the Shell's own screenshot UI uses for its window selector). The
// top-edge sampler clips that paint to the strip it needs, then lets the strip
// shader reduce it to a column summary and a 16x4 grid; the full-strip pixbuf
// path remains the fallback. No other window can leak into the sample: only
// the client actor is painted, with its embedded frame child hidden for the
// readback.
//
// Two readers share that paint path:
//   * sampleWindowColor() averages the whole content for the one-shot API;
//   * sampleWindowTop() reads only the window's top edge. If that strip has
//     one dominant colour, the chrome can use it (the sampled titlebar); a
//     photo or a video has no dominant colour and keeps the theme background.
// Both force a client repaint, so the frame samples the top strip on a timer,
// not on every damage.

import {debugLog} from '../infra/log.js';
import Mtk from 'gi://Mtk';

import {analyzeTopStrip, averagePixbuf} from './colourSample.js';
import {
    compositeTextureToPixbuf,
    sampleTopStripGpu,
} from './topStripGpu.js';

async function paintActor(actor, suspend = [], clip = null, hide = []) {
    if (!actor || actor.is_destroyed?.())
        return null;
    const hidden = [];
    for (const child of hide ?? []) {
        if (!child || child.is_destroyed?.() || !child.visible)
            continue;
        child.visible = false;
        hidden.push(child);
    }
    // Offscreen effects can paint blank or shifted content into
    // paint_to_content(); read the client's own picture instead. A bypass keeps
    // the effect's cached buffers, unlike toggling its enabled state.
    const states = suspend.filter(Boolean).map(effect => ({
        effect,
        bypass: typeof effect.setBypassed === 'function',
        enabled: effect.enabled,
    }));
    for (const state of states) {
        if (state.bypass)
            state.effect.setBypassed(true, false);
        else
            state.effect.enabled = false;
    }
    let content = null;
    try {
        content = actor.paint_to_content(clip);
    } catch (e) {
        debugLog(`[window-tweaks] colour sample: paint failed: ${e}`);
        return null;
    } finally {
        for (const state of states) {
            if (state.bypass)
                state.effect.setBypassed(false);
            else
                state.effect.enabled = state.enabled;
        }
        for (const child of hidden)
            child.visible = true;
    }
    return content?.get_texture?.() ?? null;
}

/**
 * The average colour of one window actor's content, or null when the actor
 * cannot be painted (closing, minimized, no texture yet).
 */
export async function sampleWindowColor(actor, suspend = [], hide = []) {
    const texture = await paintActor(actor, suspend, null, hide);
    if (!texture)
        return null;
    try {
        return averagePixbuf(await compositeTextureToPixbuf(texture));
    } catch (e) {
        debugLog(`[window-tweaks] colour sample: composite failed: ${e}`);
        return null;
    }
}

/**
 * The colour of the window's top edge.
 *
 * @param {Clutter.Actor} actor the window actor
 * @param {number} stripHeight the sampled strip in texture pixels (the caller
 *   converts window pixels with the actor's resource scale)
 * @param {Array<object>} [hide] child actors hidden during the readback
 * @returns {Promise<{color: {r,g,b,a}, average: {r,g,b,a}, alpha: number,
 *   uniform: boolean, coverage: number}|null>}
 */
export async function sampleWindowTop(actor, stripHeight, suspend = [],
    hide = []) {
    if (!actor || actor.is_destroyed?.())
        return null;
    const scale = actor.get_resource_scale() || 1;
    const actorWidth = Math.max(1, Math.ceil(actor.width || 0));
    // The clip rectangle is in actor coordinates while stripHeight is in
    // texture pixels. Clipping the offscreen paint keeps Mutter from rendering
    // the whole window just to read its top few rows.
    const clipHeight = Math.max(1, Math.round(stripHeight / scale));
    const clip = new Mtk.Rectangle({
        x: Math.floor(actor.x || 0),
        y: Math.floor(actor.y || 0),
        width: actorWidth,
        height: clipHeight,
    });
    const texture = await paintActor(actor, suspend, clip, hide);
    if (!texture)
        return null;
    const width = texture.get_width();
    const height = Math.min(texture.get_height(),
        Math.max(1, Math.round(stripHeight)));
    if (width < 1 || height < 1)
        return null;
    const gpuSample = await sampleTopStripGpu(texture, actor);
    if (gpuSample)
        return gpuSample;
    try {
        return analyzeTopStrip(
            await compositeTextureToPixbuf(texture, width, height));
    } catch (e) {
        debugLog(`[window-tweaks] colour sample: composite failed: ${e}`);
        return null;
    }
}
