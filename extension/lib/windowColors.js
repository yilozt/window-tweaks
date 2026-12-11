// Engineering the average colour of a window's content.
//
// The window actor is painted into an offscreen Clutter content (the same
// call the Shell's own screenshot UI uses for its window selector), the
// texture is composited into a pixbuf, scaled down and averaged. No other
// window can leak into the sample: only the client actor is painted.
//
// Used once when a frame appears, and again when the setting is turned on.
// It forces a client repaint, so it is not run on every damage.

import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import Shell from 'gi://Shell';

const SAMPLE_SIZE = 8;

function compositeToPixbuf(texture) {
    return new Promise((resolve, reject) => {
        const stream = Gio.MemoryOutputStream.new_resizable();
        try {
            Shell.Screenshot.composite_to_stream(
                texture, 0, 0, -1, -1, 1, null, 0, 0, 1, stream,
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

/** Average the opaque pixels of a pixbuf, or null when it has none. */
export function averagePixbuf(pixbuf) {
    const scaled = pixbuf.scale_simple(SAMPLE_SIZE, SAMPLE_SIZE,
        GdkPixbuf.InterpType.BILINEAR);
    if (!scaled)
        return null;
    const pixels = scaled.get_pixels();
    const stride = scaled.get_rowstride();
    const channels = scaled.get_n_channels();
    let r = 0;
    let g = 0;
    let b = 0;
    let weight = 0;
    for (let y = 0; y < SAMPLE_SIZE; y++) {
        for (let x = 0; x < SAMPLE_SIZE; x++) {
            const offset = y * stride + x * channels;
            const alpha = channels === 4 ? pixels[offset + 3] : 255;
            if (alpha === 0)
                continue;
            r += pixels[offset] * alpha;
            g += pixels[offset + 1] * alpha;
            b += pixels[offset + 2] * alpha;
            weight += alpha;
        }
    }
    if (weight === 0)
        return null;
    return {
        r: Math.round(r / weight),
        g: Math.round(g / weight),
        b: Math.round(b / weight),
    };
}

/**
 * The average colour of one window actor's content, or null when the actor
 * cannot be painted (closing, minimized, no texture yet).
 */
export async function sampleWindowColor(actor) {
    if (!actor || actor.is_destroyed?.())
        return null;
    let content = null;
    try {
        content = actor.paint_to_content(null);
    } catch (e) {
        console.log(`[ssd-frame-shell] colour sample: paint failed: ${e}`);
        return null;
    }
    if (!content)
        return null;
    const texture = content.get_texture?.();
    if (!texture)
        return null;
    try {
        return averagePixbuf(await compositeToPixbuf(texture));
    } catch (e) {
        console.log(`[ssd-frame-shell] colour sample: composite failed: ${e}`);
        return null;
    }
}
