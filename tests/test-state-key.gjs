// Standalone pure tests for deterministic cache keys and snapshot equality.
//
// Run with: gjs -m tests/test-state-key.gjs
// No GNOME Shell, GI module, display or Shell config is touched.

import {
    snapshotEquals,
    stateKey,
} from '../extension/lib/core/stateKey.js';

let checks = 0;

function assert(condition, label) {
    checks++;
    if (!condition)
        throw new Error(`FAIL: ${label}`);
}

function check(value, expected, label) {
    assert(Object.is(value, expected),
        `${label}: expected ${JSON.stringify(expected)}, ` +
        `got ${JSON.stringify(value)}`);
}

function differs(a, b, label) {
    assert(stateKey(a) !== stateKey(b), `${label}: keys should differ`);
}

function same(a, b, label) {
    assert(stateKey(a) === stateKey(b), `${label}: keys should match`);
}

// Primitives keep their type and special numeric values distinct.
same(undefined, undefined, 'undefined key is stable');
same(null, null, 'null key is stable');
same(true, true, 'boolean key is stable');
same(7, 7, 'number key is stable');
same('text', 'text', 'string key is stable');
same(12n, 12n, 'bigint key is stable');
assert(stateKey(NaN) === stateKey(NaN), 'NaN key is stable');
differs(undefined, null, 'undefined differs from null');
differs(null, 'null', 'null differs from string');
differs(undefined, 'undefined', 'undefined differs from string');
differs(1, '1', 'number differs from string');
differs(0, false, 'number differs from boolean');
differs(1, true, 'one differs from true');
differs(0, -0, 'positive and negative zero differ');
differs(Infinity, -Infinity, 'infinities differ');
differs(12n, 12, 'bigint differs from number');
differs('', undefined, 'empty string differs from undefined');
differs('', null, 'empty string differs from null');

// Arrays encode length and order, including undefined elements.
same([1, 2, 3], [1, 2, 3], 'equal arrays match');
differs([1, 2], [2, 1], 'array order matters');
differs([1, 2], [1, 2, 3], 'array length matters');
differs([undefined], [], 'undefined element is not an empty array');
differs([undefined], [null], 'undefined and null elements differ');
differs([1], 1, 'array differs from scalar');
differs([], {}, 'array differs from object');

// Nested objects are deterministic regardless of property order.
same(
    {b: {d: 2, c: [1, 'x']}, a: null},
    {a: null, b: {c: [1, 'x'], d: 2}},
    'object key order is canonical');
differs({a: 1, b: 2}, {a: 2, b: 1}, 'object values differ');
differs({a: 1}, {a: 1, b: undefined},
    'missing property differs from undefined property');
differs({a: undefined}, {}, 'undefined property is kept');
differs({a: undefined}, {a: null}, 'undefined and null fields differ');
differs({a: [1, 2]}, {a: {0: 1, 1: 2}}, 'array and object shapes differ');
differs({a: {b: {c: 1}}}, {a: {b: {c: '1'}}},
    'nested types are distinct');

// Special string delimiters cannot shift field boundaries.
differs('a|b|c', 'a|b', 'pipe in string differs');
differs(['a|b', 'c'], ['a', 'b|c'], 'pipe cannot cross array fields');
differs(['a:b', 'c'], ['a', 'b:c'], 'colon cannot cross array fields');
differs(['a,b', 'c'], ['a', 'b,c'], 'comma cannot cross array fields');
differs(['a\nb', 'c'], ['a', 'b\nc'], 'newline cannot cross array fields');
differs('s1:a', ['a'], 'length-prefixed-looking text cannot collide');
differs('a1:[s1:a]', ['a'], 'encoded-looking text cannot collide');
differs({a: 'x|y:z,s'}, {a: 'x', 'y:z,s': ''},
    'delimiters cannot cross object keys');
differs({a: '1:2'}, {a: '1', b: '2'},
    'delimiters cannot invent object fields');
differs(['a\0b'], ['a\0', 'b'],
    'embedded nul cannot cross array fields');

// Snapshot comparison recurses arrays but keeps object leaves by identity.
assert(snapshotEquals(1, 1), 'primitive snapshots match');
assert(snapshotEquals(NaN, NaN), 'NaN snapshots match');
assert(!snapshotEquals(0, -0), 'Object.is zero semantics kept');
assert(snapshotEquals(undefined, undefined), 'undefined snapshots match');
assert(snapshotEquals(null, null), 'null snapshots match');
assert(!snapshotEquals(undefined, null), 'undefined/null snapshots differ');
assert(snapshotEquals('a|b', 'a|b'), 'special strings compare equal');
assert(!snapshotEquals('a|b', 'a'), 'special strings compare different');
assert(snapshotEquals(['a', ['b', undefined]], ['a', ['b', undefined]]),
    'nested arrays compare structurally');
assert(!snapshotEquals(['a|b', 'c'], ['a', 'b|c']),
    'nested array fields stay separate');
assert(!snapshotEquals([1, 2], [1, 2, 3]),
    'different array lengths differ');
const style = {radius: 12};
assert(snapshotEquals([style], [style]),
    'identical object references match');
assert(!snapshotEquals([{radius: 12}], [{radius: 12}]),
    'distinct object references keep identity semantics');
assert(!snapshotEquals(style, {radius: 12}),
    'top-level object leaves use identity');

console.log(`state-key: ${checks} checks passed`);
