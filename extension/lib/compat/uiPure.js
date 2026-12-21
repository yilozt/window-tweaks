// Pure UI compatibility mapping helpers, kept free of GI imports.

/** Normalize a stable cursor key such as 'nw-resize' to an enum member name. */
export function normalizeCursorKey(key) {
    if (typeof key !== 'string')
        return '';
    return key.trim()
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^A-Za-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toUpperCase();
}

// GNOME 46-47 Meta.Cursor uses NORTH/SOUTH/EAST/WEST_RESIZE; 48+ uses N/S/E/W_RESIZE.
const LEGACY_CURSOR_ALIASES = Object.freeze({
    N_RESIZE: 'NORTH_RESIZE',
    S_RESIZE: 'SOUTH_RESIZE',
    E_RESIZE: 'EAST_RESIZE',
    W_RESIZE: 'WEST_RESIZE',
    NORTH_RESIZE: 'N_RESIZE',
    SOUTH_RESIZE: 'S_RESIZE',
    EAST_RESIZE: 'E_RESIZE',
    WEST_RESIZE: 'W_RESIZE',
});

/** Candidate Meta.Cursor enum names across GNOME 46-49. */
export function legacyCursorNameCandidates(name) {
    if (typeof name !== 'string' || !name)
        return [];
    const alias = LEGACY_CURSOR_ALIASES[name];
    return alias ? [name, alias] : [name];
}

/** Map BoxLayout orientation props for old (vertical) and new (orientation). */
export function mapBoxLayoutProps(props, modern, orientation) {
    const next = {...(props ?? {})};
    if (modern) {
        if (next.orientation === undefined && next.vertical !== undefined) {
            next.orientation = next.vertical
                ? orientation.VERTICAL
                : orientation.HORIZONTAL;
        }
        delete next.vertical;
        return next;
    }
    if ('orientation' in next) {
        const value = next.orientation;
        delete next.orientation;
        next.vertical = value === orientation.VERTICAL;
    } else if ('vertical' in next) {
        next.vertical = Boolean(next.vertical);
    }
    return next;
}
