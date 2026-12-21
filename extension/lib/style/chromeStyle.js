// The decoration CSS cascade.
//
// Applies the parsed stylesheets (cssSyntax.js) through the selector matcher
// (cssSelector.js): origin, !important, specificity and source order,
// shorthand expansion, inherited custom properties and media blocks. The
// value helpers live in styleValues.js; this module turns matched rules into
// the chrome style the frame and controls consume.

import {parseStylesheet} from './cssSyntax.js';
import {
    matchSelectorList,
    nodeIndexKeys,
    parseSelectorList,
    selectorIndexKeys,
} from './cssSelector.js';
import {
    MAX_REFERENCE_DEPTH,
    clamp,
    colorText,
    splitTop,
    expandReferences,
    color,
    colorizeShadow,
    parseRadii,
    parseRadius,
    CONTROL_NAMES,
    CONTROL_VARIANTS,
    lengthValue,
    pxNumber,
    firstColor,
    parseBackgroundImage,
    parseControlDeclarations,
    boxValues,
    addBox,
    boxText,
} from './styleValues.js';

// ---------------------------------------------------------------------------
// The decoration cascade
//
// cssSyntax.js parses the rules, cssSelector.js matches them against a small
// virtual GTK tree, and this section applies the CSS cascade (importance,
// origin, specificity, order), expands shorthands, inherits custom properties
// and computes the values the frame and the control widgets consume.

export const CONTROL_STATE_KEYS = {
    normal: {hover: false, active: false, backdrop: false},
    hover: {hover: true, active: false, backdrop: false},
    active: {hover: true, active: true, backdrop: false},
    backdrop: {hover: false, active: false, backdrop: true},
    backdropHover: {hover: true, active: false, backdrop: true},
    backdropActive: {hover: true, active: true, backdrop: true},
};

function mediaListMatches(media, scheme) {
    if (!media || media.length === 0)
        return true;
    return media.every(prelude => {
        const text = String(prelude ?? '').trim();
        if (!text)
            return true;
        return splitTop(text, ',').some(query => {
            let body = query.trim().toLowerCase();
            let negate = false;
            if (body.startsWith('not ')) {
                negate = true;
                body = body.slice(4).trim();
            }
            if (body.startsWith('only '))
                body = body.slice(5).trim();
            const parts = body.split(/\s+and\s+/);
            const matched = parts.every(part => {
                const match = part.trim().match(/^\((.*)\)$/);
                if (!match)
                    return true;
                const feature = match[1].trim();
                const colon = feature.indexOf(':');
                const name = (colon < 0 ? feature : feature.slice(0, colon))
                    .trim();
                const value = colon < 0 ? '' :
                    feature.slice(colon + 1).trim();
                switch (name) {
                case 'prefers-color-scheme':
                    if (value === 'dark')
                        return scheme === 'dark' || scheme === 'hc';
                    if (value === 'light')
                        return scheme === 'light';
                    return true;
                case 'prefers-contrast':
                    if (value === 'more')
                        return scheme === 'hc';
                    if (value === 'less' || value === 'no-preference')
                        return scheme !== 'hc';
                    return true;
                default:
                    // Viewport and motion features do not change the window
                    // decoration; keep their rules instead of guessing.
                    return true;
                }
            });
            return negate ? !matched : matched;
        });
    });
}

const BASE_SHEET_CACHE_LIMIT = 4;
// The installed libadwaita sheet is ~450 KB and the same text is parsed on
// every reload and scheme change. Keep its syntax tree and per-scheme prepared
// rules keyed by the source text; the user sheet is still prepared per call.
const BASE_SHEET_CACHE = new Map();

function prepareSheetFromAst(ast, origin, scheme, fallbackDefines = null,
    selectorCache = null) {
    const defines = new Map(fallbackDefines ?? []);
    for (const define of ast.defines) {
        if (mediaListMatches(define.media, scheme))
            defines.set(define.name, define.value);
    }
    const rules = [];
    for (const rule of ast.rules) {
        if (!mediaListMatches(rule.media, scheme))
            continue;
        let selectors;
        if (selectorCache) {
            if (selectorCache.has(rule)) {
                selectors = selectorCache.get(rule);
            } else {
                selectors = parseSelectorList(rule.selector);
                selectorCache.set(rule, selectors);
            }
        } else {
            selectors = parseSelectorList(rule.selector);
        }
        if (selectors.length === 0)
            continue;
        rules.push({
            origin,
            order: rule.order,
            selectors,
            declarations: rule.declarations,
            defines,
        });
    }
    return {defines, rules};
}

function prepareSheet(css, origin, scheme, fallbackDefines = null) {
    if (!css)
        return {defines: new Map(fallbackDefines ?? []), rules: []};
    return prepareSheetFromAst(parseStylesheet(css), origin, scheme,
        fallbackDefines);
}

function prepareBaseSheet(css, scheme) {
    if (!css)
        return {defines: new Map(), rules: []};
    let entry = BASE_SHEET_CACHE.get(css);
    if (entry) {
        BASE_SHEET_CACHE.delete(css);
        BASE_SHEET_CACHE.set(css, entry);
    } else {
        entry = {
            ast: parseStylesheet(css),
            selectors: new Map(),
            schemes: new Map(),
        };
        BASE_SHEET_CACHE.set(css, entry);
        while (BASE_SHEET_CACHE.size > BASE_SHEET_CACHE_LIMIT) {
            const oldest = BASE_SHEET_CACHE.keys().next().value;
            BASE_SHEET_CACHE.delete(oldest);
        }
    }
    let prepared = entry.schemes.get(scheme);
    if (!prepared) {
        prepared = prepareSheetFromAst(entry.ast, 0, scheme, null,
            entry.selectors);
        entry.schemes.set(scheme, prepared);
    }
    return prepared;
}

/** Expand @name references, but leave var() for the per-node custom map. */
function expandDefines(value, defines, depth = 0) {
    if (typeof value !== 'string' || depth > MAX_REFERENCE_DEPTH)
        return value;
    let out = '';
    let i = 0;
    while (i < value.length) {
        const ch = value[i];
        if (ch === '"' || ch === '\'') {
            const quote = ch;
            out += ch;
            i++;
            while (i < value.length) {
                out += value[i];
                if (value[i] === '\\') {
                    i++;
                    if (i < value.length)
                        out += value[i];
                } else if (value[i] === quote) {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === '@' && /[\w-]/.test(value[i + 1] ?? '')) {
            let name = '';
            i++;
            while (i < value.length && /[\w-]/.test(value[i])) {
                name += value[i];
                i++;
            }
            const raw = defines.get(name);
            out += raw !== undefined
                ? expandDefines(raw, defines, depth + 1) : `@${name}`;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

function splitSpaceTop(value) {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === '"' || ch === '\'') {
            const quote = ch;
            i++;
            while (i < value.length) {
                if (value[i] === '\\')
                    i++;
                else if (value[i] === quote)
                    break;
                i++;
            }
            continue;
        }
        if (ch === '(' || ch === '[')
            depth++;
        else if (ch === ')' || ch === ']')
            depth--;
        else if (/\s/.test(ch) && depth === 0) {
            if (value.slice(start, i).trim())
                parts.push(value.slice(start, i).trim());
            start = i + 1;
        }
    }
    if (value.slice(start).trim())
        parts.push(value.slice(start).trim());
    return parts;
}

function boxFromParts(parts) {
    if (parts.length === 0 || parts.length > 4)
        return null;
    const [top, right = top, bottom = top, left = right] = parts;
    return {top, right, bottom, left};
}

function compactBox(box) {
    if (!box)
        return null;
    if (box.top === box.right && box.top === box.bottom &&
        box.top === box.left)
        return box.top;
    if (box.top === box.bottom && box.right === box.left)
        return `${box.top} ${box.right}`;
    if (box.right === box.left)
        return `${box.top} ${box.right} ${box.bottom}`;
    return `${box.top} ${box.right} ${box.bottom} ${box.left}`;
}

function borderParts(value) {
    const parts = splitSpaceTop(value);
    let width = null;
    let style = null;
    let color = [];
    for (const part of parts) {
        if (/^(?:\d+(?:\.\d+)?px|0|thin|medium|thick)$/i.test(part) &&
            width === null) {
            width = part;
        } else if (/^(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i.test(part) &&
            style === null) {
            style = part;
        } else {
            color.push(part);
        }
    }
    return {width, style, color: color.join(' ')};
}

/**
 * Turn one declaration into the longhands the cascade compares. Shorthands
 * are a CSS feature, not a theme special case: expanding them here is what
 * makes a later `padding-right` override an earlier `padding`, for example.
 */
function expandDeclaration(name, value) {
    const lower = name.toLowerCase();
    const out = [];
    const box = (prefix, sides) => {
        const parts = splitSpaceTop(value);
        const parsed = boxFromParts(parts);
        if (!parsed)
            return false;
        out.push({name: `${prefix}-top`, value: parsed.top});
        out.push({name: `${prefix}-right`, value: parsed.right});
        out.push({name: `${prefix}-bottom`, value: parsed.bottom});
        out.push({name: `${prefix}-left`, value: parsed.left});
        return true;
    };
    if (lower === 'padding' || lower === 'margin') {
        if (box(lower))
            return out;
    }
    if (lower === 'border' || lower === 'border-top' ||
        lower === 'border-right' || lower === 'border-bottom' ||
        lower === 'border-left') {
        const parts = borderParts(value);
        if (parts.width !== null || parts.style !== null || parts.color) {
            const sides = lower === 'border'
                ? ['top', 'right', 'bottom', 'left']
                : [lower.slice('border-'.length)];
            for (const side of sides) {
                if (parts.width !== null)
                    out.push({name: `border-${side}-width`,
                        value: parts.width});
                if (parts.style !== null)
                    out.push({name: `border-${side}-style`,
                        value: parts.style});
                if (parts.color)
                    out.push({name: `border-${side}-color`,
                        value: parts.color});
            }
            return out;
        }
    }
    if (lower === 'outline') {
        const parts = borderParts(value);
        if (parts.width !== null)
            out.push({name: 'outline-width', value: parts.width});
        if (parts.style !== null)
            out.push({name: 'outline-style', value: parts.style});
        if (parts.color)
            out.push({name: 'outline-color', value: parts.color});
        return out;
    }
    if (lower === 'border-radius') {
        const [horizontal] = String(value).split('/');
        const parts = splitSpaceTop(horizontal.trim());
        if (parts.length >= 1 && parts.length <= 4) {
            const [tl, tr = tl, br = tl, bl = tr] = parts;
            out.push({name: 'border-top-left-radius', value: tl});
            out.push({name: 'border-top-right-radius', value: tr});
            out.push({name: 'border-bottom-right-radius', value: br});
            out.push({name: 'border-bottom-left-radius', value: bl});
            return out;
        }
    }
    if (lower === 'background') {
        out.push({name: 'background-color', value});
        out.push({name: 'background-image', value});
        return out;
    }
    if (lower === 'font') {
        for (const part of splitSpaceTop(value)) {
            if (/^(?:\d+(?:\.\d+)?)(?:px|pt|em|rem|%)$/i.test(part)) {
                out.push({name: 'font-size', value: part});
                break;
            }
        }
        for (const part of splitSpaceTop(value)) {
            if (/^(?:normal|bold|bolder|lighter|[1-9]00)$/i.test(part)) {
                out.push({name: 'font-weight', value: part});
                break;
            }
        }
        return out;
    }
    out.push({name: lower, value});
    return out;
}

class CssNode {
    constructor(tag, {classes = [], id = null, parent = null, states = [],
        attrs = {}} = {}) {
        this.tag = tag;
        this.classes = new Set(classes);
        this.id = id;
        this.parent = parent;
        this.states = new Set(states);
        this.attrs = attrs;
        this.children = [];
        this.isRoot = false;
        if (parent)
            parent.children.push(this);
    }

    child(tag, options = {}) {
        return new CssNode(tag, {...options, parent: this});
    }
}

function buildTree({side = 'end', control = null, maximized = false,
    state = 'normal', direction = 'ltr', ssdFrame = true} = {}) {
    const flags = CONTROL_STATE_KEYS[state] ?? CONTROL_STATE_KEYS.normal;
    const states = [];
    if (flags.backdrop)
        states.push('backdrop');
    const window = new CssNode('window', {
        classes: ['background', 'csd', ...(ssdFrame ? ['ssd-frame'] : []),
            ...(maximized ? ['maximized'] : [])],
        states,
    });
    window.isRoot = true;
    const header = window.child('headerbar', {
        classes: ['titlebar', 'default-decoration'],
        states,
    });
    const handle = header.child('windowhandle', {states});
    const box = handle.child('box', {
        classes: ['horizontal'],
        states,
    });
    const title = box.child('label', {
        classes: ['title'],
        states,
    });
    const sideBox = box.child('box', {
        classes: [side, 'horizontal'],
        states,
    });
    const controls = sideBox.child('windowcontrols', {
        classes: [side],
        states,
    });
    let button = null;
    let image = null;
    if (control) {
        const buttonStates = [...states];
        if (flags.hover)
            buttonStates.push('hover');
        if (flags.active)
            buttonStates.push('active');
        // GTK4's GtkWindowControls makes `button.image-button.<control>`;
        // the `titlebutton` class is a GTK3 convention that GTK4 never adds.
        // A theme keeps its old GTK3 rules in gtk.css (Tahoe-Dark colours the
        // traffic lights in a `button.titlebutton.close` block, whose hover
        // padding would otherwise grow and break the GTK4 control), so
        // matching them would paint a state the real window never has.
        button = controls.child('button', {
            classes: ['image-button', control],
            states: buttonStates,
        });
        image = button.child('image', {
            states: buttonStates,
        });
    }
    return {window, header, handle, box, title, sideBox, controls, button,
        image, direction};
}

function ruleIndex(rules) {
    const index = new Map();
    for (const rule of rules) {
        for (const selector of rule.selectors) {
            for (const key of selectorIndexKeys(selector)) {
                let list = index.get(key);
                if (!list) {
                    list = [];
                    index.set(key, list);
                }
                list.push(rule);
            }
        }
    }
    return index;
}

function comparePriority(left, right) {
    if (left.important !== right.important)
        return left.important ? 1 : -1;
    if (left.origin !== right.origin)
        return left.origin - right.origin;
    if (left.score !== right.score)
        return left.score - right.score;
    return left.order - right.order;
}

function cascadeNode(node, index, context) {
    const winners = new Map();
    const seen = new Set();
    for (const key of nodeIndexKeys(node)) {
        for (const rule of index.get(key) ?? []) {
            if (seen.has(rule))
                continue;
            seen.add(rule);
            const score = matchSelectorList(node, rule.selectors, context);
            if (score < 0)
                continue;
            for (const declaration of rule.declarations) {
                // @define-color is global: a user stylesheet's definition
                // replaces the theme's for every declaration that references
                // it, including rules from the theme origin. Resolve against
                // the merged names, not the names of the rule's own file.
                const raw = expandDefines(declaration.value,
                    context.defines ?? rule.defines);
                for (const item of expandDeclaration(declaration.name, raw)) {
                    const entry = {
                        value: item.value,
                        important: declaration.important,
                        origin: rule.origin,
                        score,
                        order: rule.order,
                    };
                    const previous = winners.get(item.name);
                    if (!previous || comparePriority(entry, previous) >= 0)
                        winners.set(item.name, entry);
                }
            }
        }
    }
    return winners;
}

function computeNodeMaps(node, index, context, inherited = new Map()) {
    const winners = cascadeNode(node, index, context);
    const vars = new Map(inherited);
    for (const [name, entry] of winners) {
        if (name.startsWith('--'))
            vars.set(name, entry.value);
    }
    node.winners = winners;
    node.vars = vars;
    for (const child of node.children)
        computeNodeMaps(child, index, context, vars);
}

function rawValue(node, property) {
    const entry = node?.winners?.get(property);
    if (!entry)
        return null;
    const raw = expandReferences(entry.value, new Map(), node.vars);
    return raw ?? entry.value;
}

function nodeColor(node, property) {
    const raw = rawValue(node, property);
    if (!raw)
        return null;
    return color(raw, new Map(), node.vars) ??
        firstColor(raw, new Map(), node.vars);
}

function nodeLength(node, property, options = {}) {
    const raw = rawValue(node, property);
    return raw ? lengthValue(raw, new Map(), node.vars, options) : null;
}

function nodeNumber(node, property) {
    const raw = rawValue(node, property);
    return raw ? pxNumber(raw, new Map(), node.vars) : null;
}

function nodeBox(node, property) {
    const raw = rawValue(node, property);
    return raw ? boxValues(raw, new Map(), node.vars) : null;
}

function nodeShadow(node, property) {
    const raw = rawValue(node, property);
    return raw ? colorizeShadow(raw, new Map(), node.vars) : null;
}

function nodeBackgroundImage(node, property = 'background-image') {
    const raw = rawValue(node, property);
    return raw ? parseBackgroundImage(raw) : null;
}

function nodeBackgroundColor(node, property = 'background-color') {
    const raw = rawValue(node, property);
    if (!raw)
        return null;
    const parsed = color(raw, new Map(), node.vars) ??
        firstColor(raw, new Map(), node.vars);
    return parsed;
}

function propertyMap(node, {currentColor = false} = {}) {
    const map = new Map();
    for (const name of node.winners.keys()) {
        if (name.startsWith('--'))
            continue;
        map.set(name, rawValue(node, name));
    }
    // background shorthand fallbacks
    if (!map.has('background-color') || !nodeColor(node, 'background-color')) {
        const background = rawValue(node, 'background');
        if (background) {
            const parsed = color(background, new Map(), node.vars) ??
                firstColor(background, new Map(), node.vars);
            if (parsed)
                map.set('background-color', parsed);
        }
    }
    if (!map.has('background-image')) {
        const background = rawValue(node, 'background');
        if (background)
            map.set('background-image', background);
    }
    // padding/margin longhands -> shorthand for the widget style. A single
    // side declaration leaves the CSS initial value (0) on the other sides.
    for (const prefix of ['padding', 'margin']) {
        const parts = ['top', 'right', 'bottom', 'left']
            .map(side => map.get(`${prefix}-${side}`));
        if (parts.some(value => value !== undefined)) {
            const box = boxFromParts(parts.map(value => value ?? '0'));
            if (box)
                map.set(prefix, compactBox(box));
        }
    }
    // per-corner radii -> shorthand
    if (!map.has('border-radius')) {
        const corners = ['top-left', 'top-right', 'bottom-right',
            'bottom-left'].map(corner => map.get(`border-${corner}-radius`));
        if (corners.every(value => value !== undefined))
            map.set('border-radius', `${corners[0]} ${corners[1]} ` +
                `${corners[2]} ${corners[3]}`);
    }
    // A single border value for the control widgets; keep the top side when
    // the theme draws different sides.
    if (!map.has('border')) {
        const width = map.get('border-top-width') ??
            map.get('border-width');
        const style = map.get('border-top-style') ??
            map.get('border-style');
        const colorText = map.get('border-top-color') ??
            map.get('border-color');
        if (width && style && colorText)
            map.set('border', `${width} ${style} ${colorText}`);
        else if (colorText)
            map.set('border-color', colorText);
    }
    if (currentColor) {
        const raw = rawValue(node, 'background-color');
        if (raw && /currentcolor/i.test(raw))
            map.set('background-color', raw);
    }
    return map;
}

function readControlStyle(tree) {
    const button = propertyMap(tree.button);
    const image = propertyMap(tree.image, {currentColor: true});
    return {
        button: parseControlDeclarations(button, new Map(), tree.button.vars),
        image: parseControlDeclarations(image, new Map(), tree.image.vars),
    };
}

function controlSideStyle(control, variant, state, side, index, direction,
    defines) {
    const tree = buildTree({side, control, maximized: variant ===
        'maximized', state, direction});
    computeNodeMaps(tree.window, index, {direction, defines});
    return readControlStyle(tree);
}

/** Define an enumerable property that computes its value on first access. */
function lazyProperty(target, key, compute) {
    Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get() {
            const value = compute();
            Object.defineProperty(target, key, {
                enumerable: true,
                configurable: true,
                writable: true,
                value,
            });
            return value;
        },
    });
}

/**
 * Compute the chrome style from the libadwaita base and the user's gtk.css.
 * Both sheets go through one cascade: a user normal declaration wins over a
 * theme normal declaration, an important declaration wins over a normal one,
 * and specificity/order decide inside one origin.
 */
export function computeChromeStyle({baseCss = null, userCss = null,
    scheme = 'light', direction = 'ltr'} = {}) {
    const base = prepareBaseSheet(baseCss, scheme);
    const user = prepareSheet(userCss, 1, scheme, base.defines);
    const rules = [...base.rules, ...user.rules];
    if (rules.length === 0 && user.defines.size === 0)
        return null;
    const defines = new Map(base.defines);
    for (const [name, value] of user.defines)
        defines.set(name, value);
    const index = ruleIndex(rules);

    const context = {direction, defines};
    const windowTree = buildTree({direction, ssdFrame: false});
    computeNodeMaps(windowTree.window, index, context);
    const windowBackdropTree = buildTree({state: 'backdrop', direction,
        ssdFrame: false});
    computeNodeMaps(windowBackdropTree.window, index, context);
    const normalTree = buildTree({direction});
    computeNodeMaps(normalTree.window, index, context);
    const backdropTree = buildTree({state: 'backdrop', direction});
    computeNodeMaps(backdropTree.window, index, context);
    const startTree = buildTree({side: 'start', direction});
    computeNodeMaps(startTree.window, index, context);
    const endTree = buildTree({side: 'end', direction});
    computeNodeMaps(endTree.window, index, context);

    const defineColor = name => {
        const raw = defines.get(name);
        if (raw)
            return color(raw, defines, windowTree.window.vars);
        // A theme can carry the palette only as --window-bg-color etc.
        const custom = windowTree.window.vars.get(
            `--${name.replace(/_/g, '-')}`);
        return custom ? color(custom, defines, windowTree.window.vars) : null;
    };

    const windowMap = propertyMap(windowTree.window);
    const backdropWindowMap = propertyMap(windowBackdropTree.window);
    // The frame uses the corner-radius setting over libadwaita's fallback,
    // but an explicit value in the user's gtk.css still outranks the setting.
    // Keep track of which layer supplied the radius so frames can apply that
    // precedence without confusing libadwaita's own window.csd radius for a
    // user override.
    const radiusNames = [
        '--window-radius',
        'border-radius',
        'border-top-left-radius',
        'border-top-right-radius',
        'border-bottom-right-radius',
        'border-bottom-left-radius',
    ];
    const radiusFromUser = radiusNames.some(name =>
        windowTree.window.winners.get(name)?.origin === 1);
    const radii = windowMap.get('border-radius')
        ? parseRadii(windowMap.get('border-radius'), new Map(),
            windowTree.window.vars) : null;
    const variableRadius = parseRadius(
        windowTree.window.vars.get('--window-radius'), new Map(),
        windowTree.window.vars);
    let radius = variableRadius;
    if (radii && radii.every(value => value === radii[0]))
        radius = radii[0];
    if (radius === null)
        radius = radii?.[0] ?? null;

    const outlineValue = windowMap.get('outline') ??
        windowMap.get('outline-color');
    const outlineWidthText = windowMap.get('outline-width');
    const outline = outlineValue
        ? firstColor(outlineValue, new Map(), windowTree.window.vars) : null;
    const shorthandWidth = value => {
        const match = String(value ?? '').trim().match(
            /^(\d+(?:\.\d+)?)px\b/);
        return match ? Number(match[1]) : null;
    };
    const outlineWidth = outlineWidthText
        ? pxNumber(outlineWidthText, new Map(), windowTree.window.vars)
        : (shorthandWidth(outlineValue) ?? shorthandWidth(
            windowMap.get('border')));
    const borderColor = firstColor(windowMap.get('border') ??
        windowMap.get('border-color'), new Map(), windowTree.window.vars);
    const shadow = colorizeShadow(windowMap.get('box-shadow'), new Map(),
        windowTree.window.vars);
    const backdropShadow = colorizeShadow(
        backdropWindowMap.get('box-shadow'), new Map(),
        windowBackdropTree.window.vars);

    const headerMap = propertyMap(normalTree.header);
    const headerBackdropMap = propertyMap(backdropTree.header);
    const contentMap = propertyMap(normalTree.box);
    const startControlsMap = propertyMap(startTree.controls);
    const endControlsMap = propertyMap(endTree.controls);
    const titleMap = propertyMap(normalTree.title);

    const headerbarPadding = headerMap.get('padding')
        ? boxValues(headerMap.get('padding'), new Map(),
            normalTree.header.vars) : null;
    const contentPadding = contentMap.get('padding')
        ? boxValues(contentMap.get('padding'), new Map(),
            normalTree.box.vars) : null;
    // The window's own padding insets its content; the titlebar is that
    // content's top edge, so its left and right inset must match. The top and
    // bottom are already the headerbar's and must not be counted twice.
    const windowPadding = windowMap.get('padding')
        ? boxValues(windowMap.get('padding'), new Map(),
            windowTree.window.vars) : null;
    const windowSidePadding = windowPadding
        ? {top: 0, right: windowPadding.right, bottom: 0,
            left: windowPadding.left} : null;
    const titlebarPadding = addBox(addBox(headerbarPadding, contentPadding),
        windowSidePadding);
    const topLeft = nodeNumber(normalTree.header,
        'border-top-left-radius');
    const topRight = nodeNumber(normalTree.header,
        'border-top-right-radius');
    const headerRadius = topLeft !== null || topRight !== null
        ? [topLeft ?? topRight, topRight ?? topLeft] : null;

    const title = {};
    const titlePadding = titleMap.get('padding');
    if (titlePadding)
        title.padding = titlePadding;
    for (const side of ['left', 'right', 'top', 'bottom']) {
        const value = titleMap.get(`padding-${side}`);
        if (value)
            title[`padding${side[0].toUpperCase()}${side.slice(1)}`] =
                value;
    }
    if (titleMap.get('font-size'))
        title.fontSize = titleMap.get('font-size');
    if (titleMap.get('font-weight'))
        title.fontWeight = titleMap.get('font-weight');
    if (titleMap.get('color'))
        title.color = titleMap.get('color');

    const metrics = {
        titlebarHeight: nodeNumber(normalTree.header, 'min-height'),
        headerbarPadding,
        contentPadding,
        windowPadding,
        titlebarPadding: boxText(titlebarPadding),
        titlebarRadii: headerRadius,
        controlsPadding: endControlsMap.get('padding') ?? null,
        controlsMargin: endControlsMap.get('margin') ?? null,
        controlsPaddingBox: endControlsMap.get('padding')
            ? boxValues(endControlsMap.get('padding'), new Map(),
                endTree.controls.vars) : null,
        controlsMarginBox: endControlsMap.get('margin')
            ? boxValues(endControlsMap.get('margin'), new Map(),
                endTree.controls.vars) : null,
    };

    const headerbarBg = nodeColor(normalTree.header, 'background-color') ??
        defineColor('headerbar_bg_color') ?? defineColor('window_bg_color');
    const headerbarFg = nodeColor(normalTree.header, 'color') ??
        defineColor('headerbar_fg_color') ?? defineColor('window_fg_color');
    const headerbarBackdrop = nodeColor(backdropTree.header,
        'background-color') ?? defineColor('headerbar_backdrop_color') ??
        defineColor('window_bg_color');
    const headerbarShade = firstColor(
        rawValue(normalTree.header, 'border-bottom-color') ??
        rawValue(normalTree.header, 'border-color') ??
        rawValue(normalTree.header, 'box-shadow'), new Map(),
        normalTree.header.vars) ?? defineColor('headerbar_shade_color');

    let contentOpacity = null;
    const contentFilter = rawValue(backdropTree.handle, 'filter');
    if (contentFilter) {
        const match = contentFilter.match(/opacity\(\s*([\d.]+)(%?)\s*\)/i);
        if (match)
            contentOpacity = clamp(match[2] ? Number(match[1]) / 100
                : Number(match[1]), 0, 1);
    }

    // Controls are read one button/state/side at a time by the stylist and
    // by hover changes. Build each cascade tree only when its state is asked
    // for, then remember the result for this style. The top-level
    // `controls[name][variant][state]` mirrors the end side as before.
    const controls = {};
    for (const control of CONTROL_NAMES) {
        const computed = {
            start: {normal: {}, maximized: {}},
            end: {normal: {}, maximized: {}},
        };
        const sideStyle = (side, variant, stateName) => {
            if (!(stateName in computed[side][variant])) {
                computed[side][variant][stateName] =
                    controlSideStyle(control, variant, stateName, side, index,
                        direction, defines);
            }
            return computed[side][variant][stateName];
        };
        const entry = {
            sides: {
                start: {normal: {}, maximized: {}},
                end: {normal: {}, maximized: {}},
            },
            normal: {},
            maximized: {},
        };
        for (const side of ['start', 'end']) {
            for (const variant of CONTROL_VARIANTS) {
                for (const stateName of Object.keys(CONTROL_STATE_KEYS)) {
                    lazyProperty(entry.sides[side][variant], stateName,
                        () => sideStyle(side, variant, stateName));
                }
            }
        }
        for (const variant of CONTROL_VARIANTS) {
            for (const stateName of Object.keys(CONTROL_STATE_KEYS)) {
                lazyProperty(entry[variant], stateName,
                    () => sideStyle('end', variant, stateName));
            }
        }
        controls[control] = entry;
    }

    const style = {
        windowBg: nodeBackgroundColor(windowTree.window) ??
            defineColor('window_bg_color'),
        windowFg: nodeColor(windowTree.window, 'color') ??
            defineColor('window_fg_color'),
        headerbarBg,
        headerbarFg,
        headerbarBackdrop,
        headerbarShade,
        accent: defineColor('accent_bg_color') ?? defineColor('accent_color'),
        radius,
        radii,
        radiusFromUser,
        shadow,
        backdropShadow,
        outline,
        outlineWidth,
        borderColor,
        contentOpacity,
        controls,
        controlsSpacing: endControlsMap.get('border-spacing')
            ? pxNumber(endControlsMap.get('border-spacing'), new Map(),
                endTree.controls.vars) : null,
        title,
        metrics,
    };
    return style;
}
