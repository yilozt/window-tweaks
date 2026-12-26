// Read a screenshot pixel for the smoke test.
//
//   gjs -m tests/lib/check-shot.gjs pixel <png> <x> <y> <r> <g> <b> <tolerance>
//   gjs -m tests/lib/check-shot.gjs avoid <png> <x> <y> <r> <g> <b> <tolerance>
//   gjs -m tests/lib/check-shot.gjs same  <png> <x1> <y1> <x2> <y2> <tolerance>
//
// `pixel` requires the colour to be within the tolerance, `avoid` requires it
// to be outside, and `same` requires two pixels to match within the tolerance
// (a transparent bar over the content shows the same colour). Prints
// `ok`/`fail` and exits non-zero on a failure, so a shell test can use it like
// any other check.

import GdkPixbuf from 'gi://GdkPixbuf';

const [mode, path, ...rest] = ARGV;
const numbers = rest.map(Number);
const usage = 'usage: tests/lib/check-shot.gjs pixel|avoid <png> <x> <y> ' +
    '<r> <g> <b> <tolerance> | same <png> <x1> <y1> <x2> <y2> <tolerance>';
const modes = ['pixel', 'avoid', 'same'];
const expected = mode === 'same' ? 5 : 6;
if (!modes.includes(mode) || !path || numbers.length !== expected ||
    numbers.some(value => !Number.isFinite(value))) {
    printerr(usage);
    imports.system.exit(2);
}

let pixbuf;
try {
    pixbuf = GdkPixbuf.Pixbuf.new_from_file(path);
} catch (e) {
    printerr(`check-shot: cannot read ${path}: ${e}`);
    imports.system.exit(2);
}

const channels = pixbuf.get_n_channels();
const rowstride = pixbuf.get_rowstride();
const data = pixbuf.get_pixels();
const readPixel = (x, y) => {
    if (x < 0 || y < 0 || x >= pixbuf.get_width() ||
        y >= pixbuf.get_height()) {
        printerr(`check-shot: (${x},${y}) is outside ` +
            `${pixbuf.get_width()}x${pixbuf.get_height()}`);
        imports.system.exit(2);
    }
    const offset = y * rowstride + x * channels;
    return [data[offset], data[offset + 1], data[offset + 2]];
};

if (mode === 'same') {
    const [x1, y1, x2, y2, tol] = numbers;
    const first = readPixel(x1, y1);
    const second = readPixel(x2, y2);
    const distance = Math.max(...first.map((value, index) =>
        Math.abs(value - second[index])));
    const ok = distance <= tol;
    print(`${ok ? 'ok' : 'fail'} same ${x1},${y1} ` +
        `pixel=${first.join(',')} ${x2},${y2} ` +
        `pixel=${second.join(',')} distance=${distance} tolerance=${tol}`);
    imports.system.exit(ok ? 0 : 1);
}

const [x, y, r, g, b, tol] = numbers;
const pixel = readPixel(x, y);
const distance = Math.max(...pixel.map((value, index) =>
    Math.abs(value - [r, g, b][index])));
const matches = distance <= tol;
const ok = mode === 'pixel' ? matches : !matches;

print(`${ok ? 'ok' : 'fail'} ${mode} ${x},${y} ` +
    `pixel=${pixel.join(',')} expected=${r},${g},${b} ` +
    `distance=${distance} tolerance=${tol}`);
imports.system.exit(ok ? 0 : 1);
