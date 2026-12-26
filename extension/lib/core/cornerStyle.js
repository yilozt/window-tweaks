// Corner shape identifiers shared by shader templates, settings and tests.

export const CORNER_STYLES = Object.freeze(['round', 'squircle']);
export const DEFAULT_CORNER_STYLE = 'round';

// A superellipse in the same corner box looks squarer than a circular arc of
// the same radius. Scale its radius so switching shapes keeps the corner
// visually comparable.
export const SQUIRCLE_RADIUS_SCALE = 1.5;

export function normalizeCornerStyle(value) {
    return value === 'squircle' ? 'squircle' : DEFAULT_CORNER_STYLE;
}

export function scaleCornerRadii(radii, style) {
    const scale = normalizeCornerStyle(style) === 'squircle'
        ? SQUIRCLE_RADIUS_SCALE : 1;
    const values = Array.isArray(radii) ? radii : [radii];
    return values.map(value => Math.max(0, Number(value) || 0) * scale);
}
