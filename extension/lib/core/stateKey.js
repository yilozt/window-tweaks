// Deterministic cache keys and snapshot comparisons for frame, mode, stylist
// and feature caches.
//
// `stateKey()` serialises plain data with explicit type tags and length-
// prefixed strings, so values containing separators cannot collide and object
// keys are visited in sorted order. `snapshotEquals()` compares array
// snapshots recursively while keeping object leaves by identity, for caches
// that store parsed style objects as opaque references.
//
// No GI imports; pure data in, keys/comparison out.

function encodeString(value) {
    return `s${value.length}:${value}`;
}

function encodeNumber(value) {
    if (Number.isNaN(value))
        return 'd:NaN';
    if (value === Infinity)
        return 'd:Infinity';
    if (value === -Infinity)
        return 'd:-Infinity';
    if (Object.is(value, -0))
        return 'd:-0';
    return `d:${value}`;
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object')
        return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function encode(value, stack) {
    if (value === undefined)
        return 'u';
    if (value === null)
        return 'n';
    const type = typeof value;
    if (type === 'string')
        return encodeString(value);
    if (type === 'boolean')
        return value ? 'b:1' : 'b:0';
    if (type === 'number')
        return encodeNumber(value);
    if (type === 'bigint')
        return `i:${value}`;
    if (type === 'function' || type === 'symbol')
        throw new TypeError(`stateKey: unsupported ${type} value`);
    if (!Array.isArray(value) && !isPlainObject(value))
        throw new TypeError('stateKey: unsupported object value');
    if (stack.has(value))
        throw new TypeError('stateKey: cyclic value');
    stack.add(value);
    try {
        if (Array.isArray(value)) {
            let result = `a${value.length}:[`;
            for (let i = 0; i < value.length; i++)
                result += encode(value[i], stack);
            return `${result}]`;
        }
        const keys = Object.keys(value).sort();
        let result = `o${keys.length}:{`;
        for (const key of keys)
            result += `${encodeString(key)}${encode(value[key], stack)}`;
        return `${result}}`;
    } finally {
        stack.delete(value);
    }
}

/**
 * Build a collision-safe, deterministic cache key for plain structured data.
 *
 * Supports undefined/null, booleans, finite and non-finite numbers, bigints,
 * strings, arrays and plain objects (with sorted keys). Strings are
 * length-prefixed, so delimiter characters in text cannot collide with a
 * different shape. Unsupported functions, symbols and non-plain objects are
 * rejected instead of being stringified ambiguously.
 *
 * @param {*} value structured value to encode
 * @returns {string} canonical key
 */
export function stateKey(value) {
    return encode(value, new Set());
}

/**
 * Compare snapshots where arrays are structured fields and every other leaf is
 * compared with Object.is. Object references therefore keep identity
 * semantics instead of being deep-compared.
 *
 * @param {*} a first snapshot value
 * @param {*} b second snapshot value
 * @returns {boolean} whether the snapshots match
 */
export function snapshotEquals(a, b) {
    if (Object.is(a, b))
        return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        if (!snapshotEquals(a[i], b[i]))
            return false;
    }
    return true;
}
