// Pure St.BoxLayout compatibility mapping.
// Runtime: none (pure). Kept free of GI imports.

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
