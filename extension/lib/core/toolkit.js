// Toolkit detection for CSD rounding.
//
// The decoration shader must not round an app that already rounds its own
// windows. libadwaita and libhandy draw their CSD corners themselves; the
// other toolkits get the Shell clip. A process's memory map names the UI
// library it loaded, and the more specific libraries come first.


export const SELF_ROUNDING = new Set(['libadwaita', 'libhandy']);

export const TOOLKITS = [
    ['libadwaita', /libadwaita-1\.so/],
    ['libhandy', /libhandy-1\.so/],
    ['wine', /\/wine\/(?:[\w-]+-unix\/)?ntdll\.so/],
    ['chromium', /_100_percent\.pak/],
    ['firefox', /libxul\.so/],
    ['java', /libjvm\.so/],
    ['qt', /libQt[56]Gui\.so/],
    ['gtk4', /libgtk-4\.so/],
    ['gtk3', /libgtk-3\.so/],
];

/**
 * The first matching toolkit in a process map, or null.
 * @param {string} maps
 * @returns {?string}
 */
export function toolkitFromMaps(maps) {
    if (typeof maps !== 'string' || !maps)
        return null;
    return TOOLKITS.find(([, marker]) => marker.test(maps))?.[0] ?? null;
}
