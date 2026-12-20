// CSS selector parsing and matching for the decoration tree.
//
// The decoration engine builds a small virtual GTK tree (window > headerbar >
// windowhandle > box > windowcontrols > button > image). This module parses a
// selector list once and matches it against those nodes with the real
// combinators, classes, attributes and pseudo-classes. Specificity is computed
// here too, so the cascade does not need heuristics.

const IDENT = /[A-Za-z0-9_-]/;

function isSpace(ch) {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' ||
        ch === '\f';
}

function readIdent(text, index) {
    let out = '';
    while (index < text.length) {
        const ch = text[index];
        if (ch === '\\' && index + 1 < text.length) {
            out += text[index + 1];
            index += 2;
            continue;
        }
        if (!IDENT.test(ch))
            break;
        out += ch;
        index++;
    }
    return {value: out, index};
}

function skipString(text, index) {
    const quote = text[index];
    index++;
    while (index < text.length) {
        const ch = text[index];
        index++;
        if (ch === '\\') {
            index++;
            continue;
        }
        if (ch === quote)
            return index;
    }
    return index;
}

function readBalanced(text, index, open = '(', close = ')') {
    let depth = 0;
    const start = index;
    while (index < text.length) {
        const ch = text[index];
        if (ch === '"' || ch === '\'') {
            index = skipString(text, index);
            continue;
        }
        if (ch === '\\') {
            index += 2;
            continue;
        }
        if (ch === open)
            depth++;
        else if (ch === close) {
            depth--;
            if (depth === 0)
                return {body: text.slice(start + 1, index), index: index + 1};
        }
        index++;
    }
    return {body: text.slice(start + 1), index};
}

function splitTop(text, separator) {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"' || ch === '\'') {
            i = skipString(text, i) - 1;
            continue;
        }
        if (ch === '(' || ch === '[')
            depth++;
        else if (ch === ')' || ch === ']')
            depth--;
        else if (ch === separator && depth === 0) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

function parseAttribute(body) {
    const match = body.trim().match(
        /^([\w-]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))\s*([iIsS])?)?$/);
    if (!match)
        return null;
    return {
        name: match[1],
        operator: match[2] ?? null,
        value: match[3] ?? match[4] ?? match[5] ?? null,
        insensitive: (match[6] ?? '').toLowerCase() === 'i',
    };
}

function parsePseudo(name, argument) {
    const lower = name.toLowerCase();
    if (['not', 'is', 'where', 'has'].includes(lower)) {
        return {
            name: lower,
            selectors: argument === null ? [] :
                parseSelectorList(argument),
        };
    }
    if (lower === 'nth-child' || lower === 'nth-last-child') {
        return {name: lower, argument: (argument ?? '').trim()};
    }
    return {name: lower, argument};
}

function parseCompound(text, index) {
    const compound = {
        tag: null,
        universal: false,
        id: null,
        classes: [],
        attributes: [],
        pseudos: [],
        pseudoElement: null,
    };
    let i = index;
    if (text[i] === '*') {
        compound.universal = true;
        i++;
    } else if (IDENT.test(text[i] ?? '')) {
        const ident = readIdent(text, i);
        compound.tag = ident.value;
        i = ident.index;
    }
    while (i < text.length) {
        const ch = text[i];
        if (ch === '.') {
            const ident = readIdent(text, i + 1);
            if (!ident.value)
                break;
            compound.classes.push(ident.value);
            i = ident.index;
            continue;
        }
        if (ch === '#') {
            const ident = readIdent(text, i + 1);
            if (!ident.value)
                break;
            compound.id = ident.value;
            i = ident.index;
            continue;
        }
        if (ch === '[') {
            const balanced = readBalanced(text, i, '[', ']');
            const attribute = parseAttribute(balanced.body);
            if (attribute)
                compound.attributes.push(attribute);
            i = balanced.index;
            continue;
        }
        if (ch === ':') {
            if (text[i + 1] === ':') {
                const ident = readIdent(text, i + 2);
                compound.pseudoElement = ident.value;
                i = ident.index;
                if (text[i] === '(') {
                    const balanced = readBalanced(text, i);
                    i = balanced.index;
                }
                continue;
            }
            const ident = readIdent(text, i + 1);
            if (!ident.value)
                break;
            let argument = null;
            i = ident.index;
            if (text[i] === '(') {
                const balanced = readBalanced(text, i);
                argument = balanced.body;
                i = balanced.index;
            }
            compound.pseudos.push(parsePseudo(ident.value, argument));
            continue;
        }
        break;
    }
    return {compound, index: i};
}

function parseComplex(text) {
    const compounds = [];
    const combinators = [];
    let index = 0;
    let pendingCombinator = null;
    while (index < text.length) {
        let sawSpace = false;
        while (index < text.length && isSpace(text[index])) {
            sawSpace = true;
            index++;
        }
        if (index >= text.length)
            break;
        const ch = text[index];
        if (ch === '>' || ch === '+' || ch === '~') {
            pendingCombinator = ch;
            index++;
            continue;
        }
        if (sawSpace && compounds.length > 0 && pendingCombinator === null)
            pendingCombinator = ' ';
        const parsed = parseCompound(text, index);
        if (parsed.index === index)
            return null;
        if (compounds.length > 0)
            combinators.push(pendingCombinator ?? ' ');
        compounds.push(parsed.compound);
        pendingCombinator = null;
        index = parsed.index;
    }
    return compounds.length > 0 ? {compounds, combinators} : null;
}

function addSpecificity(a, b, c, other) {
    return [a + other[0], b + other[1], c + other[2]];
}

function compareSpecificity(left, right) {
    for (let i = 0; i < 3; i++) {
        if (left[i] !== right[i])
            return left[i] - right[i];
    }
    return 0;
}

function maxSpecificity(list) {
    let best = [0, 0, 0];
    for (const selector of list) {
        if (compareSpecificity(selector.specificity, best) > 0)
            best = selector.specificity;
    }
    return best;
}

function specificityOfCompound(compound) {
    let a = compound.id ? 1 : 0;
    let b = compound.classes.length + compound.attributes.length;
    let c = compound.tag ? 1 : 0;
    if (compound.pseudoElement)
        c++;
    for (const pseudo of compound.pseudos) {
        if (pseudo.name === 'where')
            continue;
        if (['not', 'is', 'has'].includes(pseudo.name)) {
            const inner = maxSpecificity(pseudo.selectors);
            a += inner[0];
            b += inner[1];
            c += inner[2];
        } else {
            b++;
        }
    }
    return [a, b, c];
}

function parseSelectorList(text) {
    const list = [];
    for (const part of splitTop(String(text ?? ''), ',')) {
        const trimmed = part.trim();
        if (!trimmed)
            continue;
        const complex = parseComplex(trimmed);
        if (!complex)
            continue;
        let specificity = [0, 0, 0];
        for (const compound of complex.compounds) {
            const value = specificityOfCompound(compound);
            specificity = addSpecificity(...specificity, value);
        }
        list.push({...complex, text: trimmed, specificity,
            score: specificity[0] * 1e6 + specificity[1] * 1e3 +
                specificity[2]});
    }
    return list;
}

function attributeMatches(node, attribute) {
    const value = node.attrs?.[attribute.name];
    if (value === undefined)
        return false;
    if (!attribute.operator)
        return true;
    let actual = String(value);
    let expected = attribute.value ?? '';
    if (attribute.insensitive) {
        actual = actual.toLowerCase();
        expected = expected.toLowerCase();
    }
    switch (attribute.operator) {
    case '=':
        return actual === expected;
    case '~=':
        return actual.split(/\s+/).includes(expected);
    case '|=':
        return actual === expected || actual.startsWith(`${expected}-`);
    case '^=':
        return actual.startsWith(expected);
    case '$=':
        return actual.endsWith(expected);
    case '*=':
        return actual.includes(expected);
    default:
        return false;
    }
}

function nthMatches(value, expression) {
    const text = expression.toLowerCase().replace(/\s+/g, '');
    if (!text || text === 'n')
        return true;
    if (text === 'odd')
        return value % 2 === 1;
    if (text === 'even')
        return value % 2 === 0;
    const match = text.match(/^([+-]?\d*)n([+-]\d+)?$/);
    if (match) {
        const a = match[1] === '' || match[1] === '+' ? 1
            : (match[1] === '-' ? -1 : Number(match[1]));
        const b = match[2] ? Number(match[2]) : 0;
        if (a === 0)
            return value === b;
        const n = (value - b) / a;
        return Number.isInteger(n) && n >= 0;
    }
    return value === Number(text);
}

function siblingPosition(node) {
    if (!node.parent?.children)
        return {index: -1, count: 0};
    return {
        index: node.parent.children.indexOf(node) + 1,
        count: node.parent.children.length,
    };
}

function matchCompound(node, compound, context) {
    if (compound.pseudoElement)
        return false;
    if (compound.tag && compound.tag !== node.tag)
        return false;
    if (compound.id && compound.id !== node.id)
        return false;
    for (const name of compound.classes) {
        if (!node.classes?.has(name))
            return false;
    }
    for (const attribute of compound.attributes) {
        if (!attributeMatches(node, attribute))
            return false;
    }
    for (const pseudo of compound.pseudos) {
        const name = pseudo.name;
        if (name === 'not') {
            if (pseudo.selectors.some(selector =>
                matchComplex(node, selector, context)))
                return false;
            continue;
        }
        if (name === 'is' || name === 'where') {
            if (!pseudo.selectors.some(selector =>
                matchComplex(node, selector, context)))
                return false;
            continue;
        }
        if (name === 'has')
            return false;
        if (name === 'root') {
            if (!node.isRoot)
                return false;
            continue;
        }
        if (name === 'dir') {
            if ((pseudo.argument ?? '').trim().toLowerCase() !==
                context.direction)
                return false;
            continue;
        }
        if (name === 'first-child' || name === 'last-child' ||
            name === 'only-child') {
            const {index, count} = siblingPosition(node);
            if (name === 'first-child' && index !== 1)
                return false;
            if (name === 'last-child' && index !== count)
                return false;
            if (name === 'only-child' && (index !== 1 || count !== 1))
                return false;
            continue;
        }
        if (name === 'nth-child' || name === 'nth-last-child') {
            const {index, count} = siblingPosition(node);
            const value = name === 'nth-child' ? index : count - index + 1;
            if (!nthMatches(value, pseudo.argument ?? ''))
                return false;
            continue;
        }
        if (name === 'drop')
            return false;
        if (!node.states?.has(name))
            return false;
    }
    return true;
}

function matchAt(node, complex, index, context) {
    if (!node || !matchCompound(node, complex.compounds[index], context))
        return false;
    if (index === 0)
        return true;
    const combinator = complex.combinators[index - 1] ?? ' ';
    if (combinator === '>')
        return matchAt(node.parent, complex, index - 1, context);
    if (combinator === ' ') {
        for (let parent = node.parent; parent; parent = parent.parent) {
            if (matchAt(parent, complex, index - 1, context))
                return true;
        }
        return false;
    }
    const siblings = node.parent?.children ?? [];
    const position = siblings.indexOf(node);
    if (combinator === '+') {
        return position > 0 &&
            matchAt(siblings[position - 1], complex, index - 1, context);
    }
    if (combinator === '~') {
        for (let i = position - 1; i >= 0; i--) {
            if (matchAt(siblings[i], complex, index - 1, context))
                return true;
        }
    }
    return false;
}

export function matchComplex(node, complex, context) {
    return matchAt(node, complex, complex.compounds.length - 1, context);
}

/** The best matching specificity score, or -1 when the list does not match. */
export function matchSelectorList(node, selectors, context) {
    let best = -1;
    for (const selector of selectors) {
        if (matchComplex(node, selector, context) &&
            selector.score > best)
            best = selector.score;
    }
    return best;
}

/** Keys used to index a selector by its rightmost compound. */
export function selectorIndexKeys(selector) {
    const compound = selector.compounds[selector.compounds.length - 1];
    const keys = [];
    if (compound.id)
        keys.push(`#${compound.id}`);
    for (const name of compound.classes)
        keys.push(`.${name}`);
    if (compound.tag)
        keys.push(`tag:${compound.tag}`);
    if (keys.length === 0)
        keys.push('*');
    return keys;
}

export function nodeIndexKeys(node) {
    const keys = ['*'];
    if (node.id)
        keys.push(`#${node.id}`);
    for (const name of node.classes ?? [])
        keys.push(`.${name}`);
    if (node.tag)
        keys.push(`tag:${node.tag}`);
    return keys;
}

export {parseSelectorList, compareSpecificity};
