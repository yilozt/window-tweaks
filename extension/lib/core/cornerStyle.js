// Corner shape identifiers shared by shader templates, settings and tests.

export const CORNER_STYLES = Object.freeze(['round', 'squircle']);
export const DEFAULT_CORNER_STYLE = 'round';

export function normalizeCornerStyle(value) {
    return value === 'squircle' ? 'squircle' : DEFAULT_CORNER_STYLE;
}
