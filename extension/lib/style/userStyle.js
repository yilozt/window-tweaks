// User GTK CSS reading and style merging.
//
// Reads ~/.config/gtk-4.0/gtk.css (and its imports), cascades it over the
// libadwaita base through computeChromeStyle, and merges computed styles for
// the theme and control widgets.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {CONTROL_STATE_KEYS, computeChromeStyle} from './chromeStyle.js';
import {CONTROL_NAMES, CONTROL_VARIANTS, boxText, addBox, mediaMatches}
    from './styleValues.js';

const COMMENT = /\/\*[\s\S]*?\*\//g;
const IMPORT = new RegExp(
    '@import\\s+(?:url\\(\\s*(?:"([^"]*)"|\'([^\']*)\'|([^)]*))\\s*\\)' +
    '|"([^"]*)"|\'([^\']*)\')\\s*([^;]*);', 'gi');
const MAX_IMPORT_DEPTH = 16;

/**
 * @param {string} text raw gtk.css (imports already expanded)
 * @param {{scheme?: string}|string} [options] `light`, `dark` or `hc`
 */
export function parseUserStyle(text, options = {}) {
    const scheme = typeof options === 'string'
        ? options
        : (options.scheme ?? 'light');
    return computeChromeStyle({userCss: text, scheme});
}

/**
 * Layer a user's gtk.css over libadwaita's stylesheet. GTK gives the user
 * stylesheet a higher priority than the theme, so a value the user sets wins
 * even when the base selector is more specific; a value the user leaves alone
 * keeps the base. Control declarations merge property by property, which is
 * what the CSS cascade does for those small buttons too.
 */
export function mergeChromeStyles(base, user) {
    if (!base)
        return user ?? null;
    if (!user)
        return base;
    const pick = name => user[name] ?? base[name];
    return {
        windowBg: pick('windowBg'),
        windowFg: pick('windowFg'),
        headerbarBg: pick('headerbarBg'),
        headerbarFg: pick('headerbarFg'),
        headerbarBackdrop: pick('headerbarBackdrop'),
        headerbarShade: pick('headerbarShade'),
        accent: pick('accent'),
        radius: pick('radius'),
        radii: pick('radii'),
        radiusFromUser: Boolean(user?.radiusFromUser ??
            base?.radiusFromUser),
        shadow: pick('shadow'),
        backdropShadow: pick('backdropShadow'),
        outline: pick('outline'),
        outlineWidth: pick('outlineWidth'),
        borderColor: pick('borderColor'),
        contentOpacity: pick('contentOpacity'),
        controlsSpacing: pick('controlsSpacing'),
        borders: pick('borders'),
        controls: mergeControlStyles(base.controls, user.controls),
        title: {...(base.title ?? {}), ...(user.title ?? {})},
        metrics: mergeMetrics(base.metrics, user.metrics),
        files: user.files ?? base.files ?? [],
    };
}

/**
 * The theme layers contribute different pieces of the titlebar geometry: a
 * user file usually sets the `headerbar` padding while libadwaita supplies the
 * `windowhandle > box` inset. Merge those pieces, not the flattened sum.
 */
function mergeMetrics(base, user) {
    const headerbarPadding = user?.headerbarPadding ??
        base?.headerbarPadding ?? null;
    const contentPadding = user?.contentPadding ?? base?.contentPadding ?? null;
    const windowPadding = user?.windowPadding ?? base?.windowPadding ?? null;
    const windowSidePadding = windowPadding
        ? {top: 0, right: windowPadding.right, bottom: 0,
            left: windowPadding.left} : null;
    const controlsPadding = user?.controlsPaddingBox ??
        base?.controlsPaddingBox ?? null;
    const controlsMargin = user?.controlsMarginBox ??
        base?.controlsMarginBox ?? null;
    return {
        titlebarHeight: user?.titlebarHeight ?? base?.titlebarHeight ?? null,
        headerbarPadding,
        contentPadding,
        windowPadding,
        titlebarPadding: boxText(addBox(
            addBox(headerbarPadding, contentPadding), windowSidePadding)),
        titlebarRadii: user?.titlebarRadii ?? base?.titlebarRadii ?? null,
        controlsPadding: boxText(controlsPadding),
        controlsMargin: boxText(controlsMargin),
        controlsPaddingBox: controlsPadding,
        controlsMarginBox: controlsMargin,
    };
}

function mergeControlState(baseState, userState) {
    return {
        button: {...(baseState?.button ?? {}),
            ...(userState?.button ?? {})},
        image: {...(baseState?.image ?? {}),
            ...(userState?.image ?? {})},
    };
}

export function mergeControlStyles(base, user) {
    const merged = {};
    for (const name of CONTROL_NAMES) {
        merged[name] = {sides: {start: {}, end: {}}};
        for (const variant of CONTROL_VARIANTS) {
            merged[name][variant] = {};
            merged[name].sides.start[variant] = {};
            merged[name].sides.end[variant] = {};
            for (const state of Object.keys(CONTROL_STATE_KEYS)) {
                merged[name][variant][state] = mergeControlState(
                    base?.[name]?.[variant]?.[state],
                    user?.[name]?.[variant]?.[state]);
                for (const side of ['start', 'end']) {
                    merged[name].sides[side][variant][state] = mergeControlState(
                        base?.[name]?.sides?.[side]?.[variant]?.[state],
                        user?.[name]?.sides?.[side]?.[variant]?.[state]);
                }
            }
        }
    }
    return merged;
}

function readFile(path) {
    try {
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        return new TextDecoder().decode(bytes);
    } catch (_e) {
        return null;
    }
}

/**
 * A theme writes its control assets relative to its own CSS file. Resolve
 * every url() now, so the merged text does not lose the base directory of an
 * imported file. data:, resource: and file: URLs stay as they are.
 */
function absolutizeUrls(text, baseDir) {
    return text.replace(
        /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
        (match, double, single, bare) => {
            const raw = (double ?? single ?? bare ?? '').trim();
            if (!raw)
                return match;
            if (/^(?:data|resource|https?|file):/i.test(raw))
                return match;
            try {
                const path = raw.startsWith('/')
                    ? raw
                    : GLib.canonicalize_filename(raw, baseDir);
                return `url("${Gio.File.new_for_path(path).get_uri()}")`;
            } catch (_e) {
                return match;
            }
        });
}

function importedPath(url, baseDir) {
    const value = url.trim();
    if (!value || /^(https?|resource|data):/i.test(value))
        return null;
    if (value.startsWith('file://')) {
        try {
            return Gio.File.new_for_uri(value).get_path();
        } catch (_e) {
            return null;
        }
    }
    const expanded = value.startsWith('~/')
        ? GLib.build_filenamev([GLib.get_home_dir(), value.slice(2)])
        : value;
    return GLib.canonicalize_filename(expanded, baseDir);
}

function expandImports(text, baseDir, files, depth, dark, contrast) {
    if (depth > MAX_IMPORT_DEPTH)
        return text;
    // A commented-out import must stay commented; strip comments before the
    // import scan so an editor's disabled line is not loaded.
    return text.replace(COMMENT, '').replace(IMPORT,
        (_match, quoted, single, bare, quoted2, single2, media) => {
            const url = quoted ?? single ?? bare ?? quoted2 ?? single2;
            const path = url ? importedPath(url, baseDir) : null;
            if (!path || files.has(path))
                return '';
            if (media && !mediaMatches(media.toLowerCase(), dark, contrast))
                return '';
            files.add(path);
            const imported = readFile(path);
            if (imported === null)
                return '';
            return expandImports(
                absolutizeUrls(imported, GLib.path_get_dirname(path)),
                GLib.path_get_dirname(path), files, depth + 1, dark, contrast);
        });
}

/**
 * Read the user's gtk.css and its imports. `options.path` is for tests; the
 * extension always reads its own config path. `options.scheme` selects the
 * light, dark or high-contrast palette. The returned style carries the files
 * that were read so the caller can watch them.
 */
/**
 * Read the user's gtk.css and its imports. Returns the expanded text and the
 * files it came from, so the caller can cascade it over libadwaita's
 * stylesheet and watch every source file.
 */
export function readUserCss(options = {}) {
    const path = options.path ?? GLib.build_filenamev([
        GLib.get_user_config_dir(), 'gtk-4.0', 'gtk.css',
    ]);
    const main = readFile(path);
    if (main === null)
        return null;
    const files = new Set([path]);
    const scheme = typeof options === 'string'
        ? options
        : (options.scheme ?? 'light');
    const baseDir = GLib.path_get_dirname(path);
    const dark = scheme !== 'light';
    let text = expandImports(absolutizeUrls(main, baseDir), baseDir, files, 0,
        dark, scheme === 'hc');
    // GTK4 loads gtk-dark.css after gtk.css in a dark session. Themes that
    // keep the dark overrides there otherwise lose them in the chrome.
    if (dark) {
        const darkPath = GLib.build_filenamev([baseDir, 'gtk-dark.css']);
        const darkMain = readFile(darkPath);
        if (darkMain !== null) {
            files.add(darkPath);
            text += '\n' + expandImports(
                absolutizeUrls(darkMain, baseDir), baseDir, files, 0, true,
                scheme === 'hc');
        }
    }
    return {text, files: [...files]};
}

export function readUserStyle(options = {}) {
    const loaded = readUserCss(options);
    if (!loaded)
        return null;
    const style = parseUserStyle(loaded.text, options);
    if (!style)
        return null;
    style.files = loaded.files;
    return style;
}

