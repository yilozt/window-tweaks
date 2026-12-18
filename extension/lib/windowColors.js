// Engineering the colour of a window's content.
//
// The window actor is painted into an offscreen Clutter content (the same
// call the Shell's own screenshot UI uses for its window selector), the
// texture is composited into a pixbuf, scaled down and averaged. No other
// window can leak into the sample: only the client actor is painted.
//
// Two readers share that path:
//   * sampleWindowColor() averages the whole content for the one-shot API;
//   * sampleWindowTop() reads only the window's top edge. If that strip has
//     one dominant colour, the chrome can use it (the sampled titlebar); a
//     photo or a video has no dominant colour and keeps the theme background.
// Both force a client repaint, so the frame samples the top strip on a timer,
// not on every damage.

import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

import {analyzeTopStrip, averagePixbuf} from './colourSample.js';

function compositeToPixbuf(texture, width = -1, height = -1) {
    return new Promise((resolve, reject) => {
        const stream = Gio.MemoryOutputStream.new_resizable();
        try {
            Shell.Screenshot.composite_to_stream(
                texture, 0, 0, width, height, 1, null, 0, 0, 1, stream,
                (_source, result) => {
                    try {
                        resolve(Shell.Screenshot
                            .composite_to_stream_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        } catch (e) {
            reject(e);
        }
    });
}

async function paintActor(actor, suspend = []) {
    if (!actor || actor.is_destroyed?.())
        return null;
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
            state.effect.setBypassed(true);
        else
            state.effect.enabled = false;
    }
    let content = null;
    try {
        content = actor.paint_to_content(null);
    } catch (e) {
        console.log(`[ssd-frame-shell] colour sample: paint failed: ${e}`);
        return null;
    } finally {
        for (const state of states) {
            if (state.bypass)
                state.effect.setBypassed(false);
            else
                state.effect.enabled = state.enabled;
        }
    }
    return content?.get_texture?.() ?? null;
}

/**
 * The average colour of one window actor's content, or null when the actor
 * cannot be painted (closing, minimized, no texture yet).
 */
export async function sampleWindowColor(actor, suspend = []) {
    const texture = await paintActor(actor, suspend);
    if (!texture)
        return null;
    try {
        return averagePixbuf(await compositeToPixbuf(texture));
    } catch (e) {
        console.log(`[ssd-frame-shell] colour sample: composite failed: ${e}`);
        return null;
    }
}

/**
 * The colour of the window's top edge.
 *
 * @param {Clutter.Actor} actor the window actor
 * @param {number} stripHeight the sampled strip in texture pixels (the caller
 *   converts window pixels with the actor's resource scale)
 * @returns {Promise<{color: {r,g,b}, average: {r,g,b}, alpha: number,
 *   uniform: boolean, coverage: number}|null>}
 */
export async function sampleWindowTop(actor, stripHeight, suspend = []) {
    const texture = await paintActor(actor, suspend);
    if (!texture)
        return null;
    const width = texture.get_width();
    const height = Math.min(texture.get_height(),
        Math.max(1, Math.round(stripHeight)));
    if (width < 1 || height < 1)
        return null;
    try {
        return analyzeTopStrip(
            await compositeToPixbuf(texture, width, height));
    } catch (e) {
        console.log(`[ssd-frame-shell] colour sample: composite failed: ${e}`);
        return null;
    }
}
