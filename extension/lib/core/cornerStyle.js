// Corner shape identifiers shared by shader templates, settings and tests.

export const CORNER_STYLES = Object.freeze(['round', 'squircle', 'continuous']);
export const DEFAULT_CORNER_STYLE = 'round';

// Non-circular shapes live in a larger corner box than the CSS radius so
// switching shapes keeps the corner visually comparable. The continuous
// curve uses Apple's reverse-engineered corner extent.
export const SQUIRCLE_RADIUS_SCALE = 1.5;
export const CONTINUOUS_RADIUS_SCALE = 1.528665;

// Degree-6 implicit fit to the symmetric continuous corner when the corner box
// side is CONTINUOUS_RADIUS_SCALE times the nominal radius.
export const CONTINUOUS_CORNERS = Object.freeze({
    C: 3.22252094,
    C2: 1.22252094,
    D: -2.21660441,
    E: 1.72647525,
});

export function normalizeCornerStyle(value) {
    return CORNER_STYLES.includes(value) ? value : DEFAULT_CORNER_STYLE;
}

export function usesImplicitCornerShape(style) {
    return normalizeCornerStyle(style) !== 'round';
}

export function cornerRadiusScale(style) {
    switch (normalizeCornerStyle(style)) {
    case 'squircle':
        return SQUIRCLE_RADIUS_SCALE;
    case 'continuous':
        return CONTINUOUS_RADIUS_SCALE;
    default:
        return 1;
    }
}

export function scaleCornerRadii(radii, style) {
    const scale = cornerRadiusScale(style);
    const values = Array.isArray(radii) ? radii : [radii];
    return values.map(value => Math.max(0, Number(value) || 0) * scale);
}
