// Pure accelerator parsing for keybinding synthesis.
// Runtime: none (pure). Splits a Mutter accelerator label into modifier and
// key keysym names; keyboard.js maps those names to Clutter keyvals.

const MODIFIER_KEYSYMS = Object.freeze({
    alt: 'Alt_L',
    control: 'Control_L',
    ctrl: 'Control_L',
    hyper: 'Hyper_L',
    meta: 'Meta_L',
    mod1: 'Alt_L',
    primary: 'Control_L',
    shift: 'Shift_L',
    super: 'Super_L',
});

/**
 * Parse a single-stroke accelerator label such as `<Super>Left` into the
 * left-hand modifier keysym names and the key keysym name. Returns null for
 * an empty, disabled or unsupported label.
 */
export function parseAccelerator(accelerator) {
    if (typeof accelerator !== 'string')
        return null;
    let rest = accelerator.trim();
    if (!rest || rest === 'disabled')
        return null;
    const modifiers = [];
    while (rest.startsWith('<')) {
        const end = rest.indexOf('>');
        if (end < 2)
            return null;
        const token = rest.slice(1, end).trim().toLowerCase();
        const modifier = MODIFIER_KEYSYMS[token];
        if (!modifier)
            return null;
        if (!modifiers.includes(modifier))
            modifiers.push(modifier);
        rest = rest.slice(end + 1).trim();
    }
    if (!rest || rest.includes('<') || rest.includes('>'))
        return null;
    return {modifiers, key: rest};
}
