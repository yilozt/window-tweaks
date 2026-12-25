// Standalone pure-logic tests for the compatibility helpers, the tag matcher
// and the shader declaration sources.
//
// Run with: gjs -m tests/test-compat.gjs
// No GNOME Shell, GI module, display or Shell config is touched.

import {
    buildCapabilities,
    compareVersions,
    parseVersion,
    versionAtLeast,
} from '../extension/lib/compat/version.js';
import {
    FORCE_SCALAR_ENV,
    forceScalarUniforms,
    resolveScalarUniforms,
    rewriteUniformDeclarations,
    scalarUniformUploads,
    uniformComponentNames,
    validateUniformDeclarations,
} from '../extension/lib/compat/renderPure.js';
import {
    buildGrabOpArgs,
    grabEventInfo,
    grabEventTimestamp,
} from '../extension/lib/compat/shellPure.js';
import {
    legacyCursorNameCandidates,
    normalizeCursorKey,
} from '../extension/lib/compat/cursorPure.js';
import {mapBoxLayoutProps} from '../extension/lib/compat/layoutPure.js';
import {parseAccelerator} from '../extension/lib/compat/keyboardPure.js';
import {DECORATION_SHADER} from '../extension/lib/chrome/decorationShader.js';
import {
    MAX_SHADOW_LAYERS,
    WINDOW_CHROME_SHADERS,
} from '../extension/lib/chrome/windowChromeShader.js';
import {
    TOP_STRIP_COLUMN_SHADER,
    TOP_STRIP_GRID_SHADER,
} from '../extension/lib/color/topStripShader.js';
import {
    ProxyTagCache,
    matchProxyTags,
    parseProxyTagDocument,
    parseProxyTagFrame,
} from '../extension/lib/core/tagMatcher.js';

let checks = 0;

function assert(condition, label) {
    checks++;
    if (!condition)
        throw new Error(`FAIL: ${label}`);
}

function check(value, expected, label) {
    assert(Object.is(value, expected),
        `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
}

function checkArray(actual, expected, label) {
    assert(Array.isArray(actual) && actual.length === expected.length &&
        actual.every((value, index) => Object.is(value, expected[index])),
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function throws(fn, pattern, label) {
    checks++;
    try {
        fn();
    } catch (e) {
        if (pattern.test(String(e)))
            return;
        throw new Error(`FAIL: ${label}: unexpected error ${e}`);
    }
    throw new Error(`FAIL: ${label}: expected an error`);
}

// Version parsing uses numeric segments, not floating point.
{
    checkArray(parseVersion('46.10'), [46, 10], 'parse 46.10');
    checkArray(parseVersion('48.6'), [48, 6], 'parse 48.6');
    checkArray(parseVersion('49.1'), [49, 1], 'parse 49.1');
    checkArray(parseVersion('51.2'), [51, 2], 'parse 51.2');
    checkArray(parseVersion('48'), [48], 'parse major only');
    checkArray(parseVersion('48.6.1'), [48, 6, 1], 'parse patch');
    checkArray(parseVersion('not-a-version'), [0], 'parse invalid');
    checkArray(parseVersion([50, 7]), [50, 7], 'parse tuple');

    check(compareVersions('48.6', '48.10'), -1, '48.6 < 48.10');
    check(compareVersions('49.0', '48.10'), 1, '49.0 > 48.10');
    check(compareVersions('48.6', [48, 6, 0]), 0, 'padding zeroes');
    check(versionAtLeast('48.6', [48, 6]), true, '48.6 >= 48.6');
    check(versionAtLeast('48.5', [48, 6]), false, '48.5 < 48.6');
    check(versionAtLeast('49.1', [49, 1]), true, '49.1 >= 49.1');
}

// Capability table boundaries.
{
    const names = [
        'accentColor',
        'actorContext',
        'boxOrientation',
        'modernGrab',
        'modernMaximized',
        'nativeWindowTags',
        'coglUniformArrays',
        'externalConstraint',
        'nativeCursor',
    ];
    const expected = [
        ['46', false, false, false, false, false, false, false, false, false],
        ['47', true, true, false, false, false, false, false, false, false],
        ['48.0', true, true, true, false, false, false, false, false, false],
        ['48.5', true, true, true, false, false, false, false, false, false],
        ['48.6', true, true, true, false, false, false, true, false, false],
        ['48.9', true, true, true, false, false, false, true, false, false],
        ['49.0', true, true, true, true, true, true, false, false, false],
        ['49.1', true, true, true, true, true, true, true, false, false],
        ['50', true, true, true, true, true, true, true, true, true],
        ['51', true, true, true, true, true, true, true, true, true],
    ];
    for (const [version, ...flags] of expected) {
        const caps = buildCapabilities(version);
        assert(Object.isFrozen(caps), `${version} caps frozen`);
        names.forEach((name, index) =>
            check(caps[name], flags[index], `${version} ${name}`));
    }
}

// Uniform declaration rewriting and component-name mapping.
{
    const declarations = `uniform vec2 actorSize;
uniform vec3 direction;
uniform vec4 radii;
uniform float texelScale;
float helper(vec2 p) {
    return p.x;
}`;
    const scalar = rewriteUniformDeclarations(declarations, {scalar: true});
    const text = scalar.declarations;
    assert(text.includes('uniform float actorSize_x;'), 'vec2 x scalar');
    assert(text.includes('uniform float actorSize_y;'), 'vec2 y scalar');
    assert(text.includes('#define actorSize vec2(actorSize_x, actorSize_y)'),
        'vec2 macro');
    assert(text.includes('uniform float direction_z;'), 'vec3 z scalar');
    assert(text.includes('#define direction vec3(direction_x, direction_y, direction_z)'),
        'vec3 macro');
    assert(text.includes('uniform float radii_w;'), 'vec4 w scalar');
    assert(text.includes('#define radii vec4(radii_x, radii_y, radii_z, radii_w)'),
        'vec4 macro');
    assert(text.includes('uniform float texelScale;'),
        'float declaration kept');
    assert(text.includes('float helper(vec2 p)'), 'code declaration kept');
    assert(!text.includes('uniform vec2 actorSize;'), 'vec2 replaced');
    assert(!text.includes('uniform vec4 radii;'), 'vec4 replaced');

    checkArray(scalar.layout.get('actorSize').components,
        ['actorSize_x', 'actorSize_y'], 'vec2 components');
    check(scalar.layout.get('actorSize').size, 2, 'vec2 size');
    check(scalar.layout.get('actorSize').scalar, true, 'vec2 scalar flag');
    checkArray(scalar.layout.get('radii').components,
        ['radii_x', 'radii_y', 'radii_z', 'radii_w'], 'vec4 components');
    check(scalar.layout.get('texelScale').size, 1, 'float size');
    check(scalar.layout.get('texelScale').scalar, false, 'float scalar flag');

    const direct = rewriteUniformDeclarations(declarations, {scalar: false});
    check(direct.declarations, declarations, 'direct declarations unchanged');
    checkArray(direct.layout.get('radii').components, ['radii'],
        'direct component name');
    check(direct.layout.get('radii').scalar, false, 'direct scalar flag');

    checkArray(uniformComponentNames('radii', 4),
        ['radii_x', 'radii_y', 'radii_z', 'radii_w'], 'component names 4');
    checkArray(uniformComponentNames('texelScale', 1), ['texelScale'],
        'component names 1');

    const uploads = scalarUniformUploads(scalar.layout, 'radii', [1, 2, 3, 4]);
    checkArray(uploads.map(item => item.name),
        ['radii_x', 'radii_y', 'radii_z', 'radii_w'], 'upload names');
    checkArray(uploads.map(item => item.value), [1, 2, 3, 4],
        'upload values');
    const partial = scalarUniformUploads(scalar.layout, 'actorSize', [5]);
    checkArray(partial.map(item => item.value), [5, 0],
        'missing component defaults to zero');
    const scalarUploads =
        scalarUniformUploads(scalar.layout, 'texelScale', [2]);
    checkArray(scalarUploads.map(item => item.name), ['texelScale'],
        'scalar upload name');
    checkArray(scalarUploads.map(item => item.value), [2],
        'scalar upload value');
    checkArray(scalarUniformUploads(scalar.layout, 'missing', [1]), [],
        'unknown upload');

    check(resolveScalarUniforms(buildCapabilities('51'), false), false,
        '51 direct path');
    check(resolveScalarUniforms(buildCapabilities('51'), true), true,
        '51 forced scalar path');
    check(resolveScalarUniforms(buildCapabilities('48.5'), false), true,
        '48.5 scalar path');
    check(resolveScalarUniforms(buildCapabilities('48.6'), false), false,
        '48.6 direct path');
    check(resolveScalarUniforms(buildCapabilities('49.0'), false), true,
        '49.0 scalar path');
    check(resolveScalarUniforms(buildCapabilities('49.1'), false), false,
        '49.1 direct path');
    check(resolveScalarUniforms(buildCapabilities('50'), false), false,
        '50 direct path');

    check(FORCE_SCALAR_ENV, 'SSD_FRAME_FORCE_SCALAR_UNIFORMS',
        'force scalar env name');
    check(forceScalarUniforms('1'), true, 'force scalar env 1');
    check(forceScalarUniforms('0'), false, 'force scalar env 0');
    check(forceScalarUniforms('true'), false, 'force scalar env true');
    check(forceScalarUniforms(''), false, 'force scalar env empty');
    check(forceScalarUniforms(null), false, 'force scalar env missing');
}


// Unsupported or duplicated uniform declarations fail loudly.
{
    throws(() => rewriteUniformDeclarations('uniform mat4 transform;',
        {scalar: true}), /unsupported shader uniform declaration/,
    'mat4 declaration rejected');
    throws(() => rewriteUniformDeclarations('uniform vec2 a, b;',
        {scalar: true}), /unsupported shader uniform declaration/,
    'multiple declarators rejected');
    throws(() => rewriteUniformDeclarations(
        'uniform vec2 a;\nuniform float a;', {scalar: true}),
    /duplicate shader uniform declaration/, 'duplicate uniform rejected');
    throws(() => validateUniformDeclarations('uniform vec4 missing;',
        new Map()), /not parsed into the layout/,
    'missing layout entry rejected');
    check(validateUniformDeclarations('uniform vec4 present;',
        new Map([['present', {size: 4}]])), 1,
    'validation counts parsed uniforms');
}

// Every real shader source rewrites all uniforms into matching components.
{
    const checkShaderSource = (label, source, expected) => {
        const scalar = rewriteUniformDeclarations(source.declarations,
            {scalar: true});
        const direct = rewriteUniformDeclarations(source.declarations,
            {scalar: false});
        check(validateUniformDeclarations(source.declarations, scalar.layout),
            expected.length, `${label} scalar uniform count`);
        checkArray([...scalar.layout.keys()].sort(),
            expected.map(([name]) => name).sort(), `${label} uniform names`);
        assert(typeof source.code === 'string' && source.code.length > 0,
            `${label} code present`);
        for (const [name, size] of expected) {
            const entry = scalar.layout.get(name);
            check(entry.size, size, `${label} ${name} size`);
            checkArray(entry.components, uniformComponentNames(name, size),
                `${label} ${name} components`);
            if (size > 1) {
                check(entry.scalar, true, `${label} ${name} scalar flag`);
                for (const component of entry.components) {
                    assert(scalar.declarations.includes(
                        `uniform float ${component};`),
                    `${label} ${name} scalar ${component}`);
                }
                assert(scalar.declarations.includes(
                    `#define ${name} vec${size}(${entry.components.join(', ')})`),
                `${label} ${name} macro`);
                const values = Array.from({length: size},
                    (_, index) => index + 1);
                const uploads = scalarUniformUploads(scalar.layout, name,
                    values);
                checkArray(uploads.map(item => item.name), entry.components,
                    `${label} ${name} upload components`);
                checkArray(uploads.map(item => item.value), values,
                    `${label} ${name} upload values`);
            } else {
                check(entry.scalar, false, `${label} ${name} scalar flag`);
                assert(scalar.declarations.includes(
                    `uniform float ${name};`),
                `${label} ${name} scalar kept`);
            }
        }
        check(validateUniformDeclarations(source.declarations, direct.layout),
            expected.length, `${label} direct uniform count`);
        check(direct.declarations, source.declarations,
            `${label} direct unchanged`);
        for (const [name, size] of expected) {
            const entry = direct.layout.get(name);
            check(entry.size, size, `${label} direct ${name} size`);
            check(entry.scalar, false, `${label} direct ${name} scalar flag`);
            checkArray(entry.components, [name],
                `${label} direct ${name} components`);
        }
    };

    checkShaderSource('decoration shader', DECORATION_SHADER, [
        ['actorSize', 2],
        ['windowOffset', 2],
        ['windowSize', 2],
        ['radii', 4],
        ['fboMap', 4],
        ['texelScale', 1],
    ]);
    checkShaderSource('top strip column shader', TOP_STRIP_COLUMN_SHADER, [
        ['sourceSize', 2],
        ['outputSize', 2],
    ]);
    checkShaderSource('top strip grid shader', TOP_STRIP_GRID_SHADER, [
        ['sourceSize', 2],
        ['trimRect', 4],
        ['gridSize', 2],
    ]);
    for (let count = 0; count <= MAX_SHADOW_LAYERS; count++) {
        const expected = [
            ['actorSize', 2],
            ['windowOffset', 2],
            ['windowSize', 2],
            ['radii', 4],
            ['texelScale', 1],
            ['paintOpacity', 1],
            ['shadowOpacity', 1],
            ['outlineColor', 4],
            ['outlineWidth', 1],
        ];
        for (let i = 0; i < count; i++) {
            expected.push([`shadowShape${i}`, 4]);
            expected.push([`shadowColor${i}`, 4]);
        }
        checkShaderSource(`window chrome shader[${count}]`,
            WINDOW_CHROME_SHADERS[count], expected);
    }
}

// Multi-instance shadow uniforms keep distinct names per layer.
{
    const declarations = `uniform vec4 shadowShape0;
uniform vec4 shadowColor0;
uniform vec4 shadowShape1;
uniform vec4 shadowColor1;
uniform vec2 actorSize;`;
    const scalar = rewriteUniformDeclarations(declarations, {scalar: true});
    for (let i = 0; i < 2; i++) {
        for (const name of [`shadowShape${i}`, `shadowColor${i}`]) {
            const components = uniformComponentNames(name, 4);
            const uploads = scalarUniformUploads(scalar.layout, name,
                [i + 1, i + 2, i + 3, i + 4]);
            checkArray(scalar.layout.get(name).components, components,
                `${name} components`);
            checkArray(uploads.map(item => item.name), components,
                `${name} upload names`);
            checkArray(uploads.map(item => item.value),
                [i + 1, i + 2, i + 3, i + 4], `${name} upload values`);
            assert(scalar.declarations.includes(
                `#define ${name} vec4(${components.join(', ')})`),
            `${name} macro`);
        }
    }
    assert(scalar.declarations.includes('uniform float shadowShape1_x;'),
        'second shadow shape scalar x');
    assert(scalar.declarations.includes('uniform float shadowColor1_w;'),
        'second shadow color scalar w');
    assert(!scalar.declarations.includes('shadowShape2_x'),
        'no extra shadow layer');
    checkArray(scalar.layout.get('actorSize').components,
        ['actorSize_x', 'actorSize_y'], 'mixed declaration actorSize');

    const direct = rewriteUniformDeclarations(declarations, {scalar: false});
    check(direct.declarations, declarations, 'multi shadow direct unchanged');
    checkArray(direct.layout.get('shadowShape1').components,
        ['shadowShape1'], 'multi shadow direct components');
}

// Grab signature dispatch: 46-48 old five args after win, 49+ sprite args.
{
    const device = {kind: 'pointer'};
    const sprite = {kind: 'sprite'};
    const event = {
        get_device: () => device,
        get_time: () => 1234,
    };
    const info = grabEventInfo(event);
    check(info.device, device, 'event device');
    check(info.timestamp, 1234, 'event timestamp');
    const missing = grabEventInfo(null);
    check(missing.device, null, 'missing device');
    check(missing.timestamp, 0, 'missing timestamp');
    check(grabEventTimestamp(event), 1234, 'timestamp only');
    check(grabEventTimestamp({get_time: () => 99}), 99,
        'timestamp ignores device');
    check(grabEventTimestamp(null), 0, 'missing timestamp only');

    const oldArgs = buildGrabOpArgs({
        modernGrab: false,
        op: 7,
        device,
        timestamp: 1234,
        sprite,
    });
    checkArray(oldArgs, [7, device, null, 1234, null], 'old grab args');
    check(oldArgs.length + 1, 6, 'old grab total parameters');

    const modernArgs = buildGrabOpArgs({
        modernGrab: true,
        op: 7,
        device,
        timestamp: 1234,
        sprite,
    });
    checkArray(modernArgs, [7, sprite, 1234, null], 'modern grab args');
    check(modernArgs.length + 1, 5, 'modern grab total parameters');

    checkArray(buildGrabOpArgs({modernGrab: true, op: 7}),
        [7, null, 0, null], 'modern grab null sprite');
    checkArray(buildGrabOpArgs({modernGrab: false, op: 7}),
        [7, null, null, 0, null], 'old grab null device');

    const hint = {x: 4, y: 5};
    checkArray(buildGrabOpArgs({
        modernGrab: true,
        op: 7,
        sprite,
        timestamp: 1234,
        posHint: hint,
    }), [7, sprite, 1234, hint], 'modern grab pos hint');
    checkArray(buildGrabOpArgs({
        modernGrab: false,
        op: 7,
        device,
        timestamp: 1234,
        posHint: hint,
    }), [7, device, null, 1234, hint], 'old grab pos hint');
}

// BoxLayout property mapping and cursor key normalization.
{
    const orientation = {VERTICAL: 1, HORIZONTAL: 0};
    const oldVertical = mapBoxLayoutProps({
        orientation: orientation.VERTICAL,
        spacing: 4,
    }, false, orientation);
    check(oldVertical.vertical, true, 'old vertical true');
    check('orientation' in oldVertical, false, 'old orientation removed');
    check(oldVertical.spacing, 4, 'old props kept');

    const oldHorizontal = mapBoxLayoutProps({
        orientation: orientation.HORIZONTAL,
    }, false, orientation);
    check(oldHorizontal.vertical, false, 'old horizontal false');

    const modern = mapBoxLayoutProps({
        orientation: orientation.VERTICAL,
        spacing: 4,
    }, true, orientation);
    check(modern.orientation, orientation.VERTICAL, 'modern orientation kept');
    check('vertical' in modern, false, 'modern no vertical');

    const legacyOnModern = mapBoxLayoutProps({vertical: true}, true,
        orientation);
    check(legacyOnModern.orientation, orientation.VERTICAL,
        'modern vertical mapped');
    check('vertical' in legacyOnModern, false, 'modern legacy removed');

    check(normalizeCursorKey('nw-resize'), 'NW_RESIZE', 'cursor nw');
    check(normalizeCursorKey('SE_RESIZE'), 'SE_RESIZE', 'cursor se');
    check(normalizeCursorKey('nwResize'), 'NW_RESIZE', 'cursor camel');

    checkArray(legacyCursorNameCandidates('N_RESIZE'),
        ['N_RESIZE', 'NORTH_RESIZE'], 'cursor N old alias');
    checkArray(legacyCursorNameCandidates('S_RESIZE'),
        ['S_RESIZE', 'SOUTH_RESIZE'], 'cursor S old alias');
    checkArray(legacyCursorNameCandidates('E_RESIZE'),
        ['E_RESIZE', 'EAST_RESIZE'], 'cursor E old alias');
    checkArray(legacyCursorNameCandidates('W_RESIZE'),
        ['W_RESIZE', 'WEST_RESIZE'], 'cursor W old alias');
    checkArray(legacyCursorNameCandidates('NW_RESIZE'),
        ['NW_RESIZE'], 'cursor nw unchanged');
    checkArray(legacyCursorNameCandidates('NORTH_RESIZE'),
        ['NORTH_RESIZE', 'N_RESIZE'], 'cursor old N modern alias');
    checkArray(legacyCursorNameCandidates(''), [], 'cursor empty');

    for (const key of ['n-resize', 's-resize', 'e-resize', 'w-resize',
        'nw-resize', 'ne-resize', 'sw-resize', 'se-resize']) {
        const name = normalizeCursorKey(key);
        const candidates = legacyCursorNameCandidates(name);
        assert(candidates.length >= 1 && candidates[0] === name,
            `cursor ${key} keeps primary name`);
    }
    check(legacyCursorNameCandidates(normalizeCursorKey('n-resize'))
        .includes('NORTH_RESIZE'), true, 'cursor n resolves 46-47 enum');
    check(legacyCursorNameCandidates(normalizeCursorKey('s-resize'))
        .includes('SOUTH_RESIZE'), true, 'cursor s resolves 46-47 enum');
    check(legacyCursorNameCandidates(normalizeCursorKey('e-resize'))
        .includes('EAST_RESIZE'), true, 'cursor e resolves 46-47 enum');
    check(legacyCursorNameCandidates(normalizeCursorKey('w-resize'))
        .includes('WEST_RESIZE'), true, 'cursor w resolves 46-47 enum');
}

// Tag channel frame parser, cache and matcher (GNOME Shell 46-48 fallback).
{
    const document = parseProxyTagDocument(JSON.stringify({
        version: 1,
        proxy_pid: 321,
        entries: [
            {
                client: 4,
                win: 9,
                pid: 1234,
                app_id: 'org.example.App',
                title: 'Example Window',
                geometry: [0, 0, 420, 260],
                tag: 'ssd-frame:ssd',
            },
            {
                client: 4,
                win: 10,
                pid: 1234,
                app_id: null,
                title: null,
                geometry: null,
                tag: 'ssd-frame:csd',
            },
        ],
    }));
    check(document.proxyPid, 321, 'tag document proxy pid');
    check(document.entries.length, 2, 'tag document entries');
    check(document.entries[0].key, '321:4:9', 'tag entry key');
    check(document.entries[0].proxyPid, 321, 'tag entry proxy pid');
    check(document.entries[0].pid, 1234, 'tag entry client pid');
    check(document.entries[0].appId, 'org.example.App', 'tag entry app id');
    check(document.entries[0].title, 'Example Window', 'tag entry title');
    checkArray(document.entries[0].geometry, [0, 0, 420, 260],
        'tag entry geometry');
    check(document.entries[0].tag, 'ssd-frame:ssd', 'tag entry tag');
    check(document.entries[1].appId, '', 'missing app id is empty');
    check(document.entries[1].title, '', 'missing title is empty');
    check(document.entries[1].geometry, null, 'missing geometry is null');

    const malformed = parseProxyTagDocument('{not json');
    check(malformed.proxyPid, 0, 'malformed doc has no pid');
    check(malformed.entries.length, 0, 'malformed doc has no entries');
    const filtered = parseProxyTagDocument(JSON.stringify({
        version: 1,
        proxy_pid: 7,
        entries: [
            {client: 1, win: 1, pid: 0, tag: 'ssd-frame:ssd'},
            {client: 1, win: 2, pid: 10, tag: 'ssd-frame:other'},
            {client: 1, win: 3, pid: 10, tag: 'ssd-frame:none'},
        ],
    }));
    check(filtered.entries.length, 1, 'invalid entries filtered');
    check(filtered.entries[0].tag, 'ssd-frame:none', 'valid tag kept');

    const windows = [
        {key: 'w1', order: 1, pid: 321, appIds: ['org.example.app'],
            title: 'Example Window', width: 420, height: 260},
        {key: 'w2', order: 2, pid: 321, appIds: ['org.example.app'],
            title: 'Other', width: 420, height: 260},
        {key: 'w3', order: 3, pid: 55, appIds: ['org.example.app'],
            title: 'Example Window', width: 420, height: 260},
        {key: 'w4', order: 4, pid: 1234, appIds: ['org.example.app'],
            title: 'Example Window', width: 420, height: 260},
    ];
    const matched = matchProxyTags(document.entries, windows);
    check(matched.get('w1'), 'ssd-frame:ssd', 'matched app and title');
    check(matched.has('w2'), true, 'pid-only entry gets a fallback window');
    check(matched.get('w2'), 'ssd-frame:csd', 'second entry assigned once');
    check(matched.has('w3'), false, 'different pid does not match');
    check(matched.has('w4'), false,
        'client pid does not match when proxy pid is known');
    check(matched.size, 2, 'one tag per matched window');

    const byGeometry = matchProxyTags([
        {key: 'a', pid: 9, appId: 'app', title: 'same',
            geometry: [0, 0, 100, 100], tag: 'ssd-frame:ssd'},
        {key: 'b', pid: 9, appId: 'app', title: 'same',
            geometry: [0, 0, 300, 200], tag: 'ssd-frame:csd'},
    ], [
        {key: 'small', order: 2, pid: 9, appIds: ['app'], title: 'same',
            width: 100, height: 100},
        {key: 'large', order: 1, pid: 9, appIds: ['app'], title: 'same',
            width: 300, height: 200},
    ]);
    check(byGeometry.get('small'), 'ssd-frame:ssd',
        'geometry breaks duplicate title tie');
    check(byGeometry.get('large'), 'ssd-frame:csd',
        'geometry picks the other duplicate');

    check(matchProxyTags([
        {key: 'm', pid: 1, appId: 'wanted', title: 'T',
            tag: 'ssd-frame:ssd'},
    ], [
        {key: 'w', pid: 1, appIds: ['other'], title: 'T'},
    ]).size, 0, 'mismatched app id is not tagged');
    check(matchProxyTags([
        {key: 'm', pid: 1, appId: '', title: 'Wanted',
            tag: 'ssd-frame:ssd'},
    ], [
        {key: 'w', pid: 1, appIds: [], title: 'Other'},
    ]).size, 0, 'mismatched title is not tagged');
    check(matchProxyTags([], windows).size, 0, 'no entries no tags');
    check(matchProxyTags([{key: 'm', pid: 1, tag: 'ssd-frame:ssd'}], [])
        .size, 0, 'no windows no tags');
    checkArray([...matchProxyTags([
        {key: 'm', pid: 1, tag: 'ssd-frame:ssd'},
    ], [{key: 'w', pid: 1}]).keys()], ['w'], 'pid-only match');
}


// Tag channel frames, cache updates and disconnect cleanup.
{
    const full = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 321,
        full: true,
        entries: [
            {
                client: 4,
                win: 9,
                pid: 1234,
                app_id: 'org.example.App',
                title: 'Example Window',
                geometry: [0, 0, 420, 260],
                tag: 'ssd-frame:ssd',
            },
            {
                client: 4,
                win: 10,
                pid: 1234,
                app_id: null,
                title: null,
                geometry: null,
                tag: 'ssd-frame:csd',
            },
        ],
    }));
    check(full.version, 1, 'frame version');
    check(full.proxyPid, 321, 'frame proxy pid');
    check(full.full, true, 'frame full flag');
    check(full.entries.length, 2, 'frame entries');
    check(full.entries[0].key, '321:4:9', 'frame entry key');
    check(full.entries[0].appIdLower, 'org.example.app',
        'frame entry normalized app id');
    checkArray(full.removed, [], 'full frame has no removals');

    const delta = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 321,
        full: false,
        entries: [{
            client: 4,
            win: 9,
            pid: 1234,
            app_id: 'org.example.App',
            title: 'Renamed',
            geometry: [0, 0, 500, 300],
            tag: 'ssd-frame:ssd',
        }],
        removed: [[4, 10]],
    }));
    check(delta.full, false, 'delta full flag');
    check(delta.entries[0].title, 'Renamed', 'delta entry title');
    check(delta.removed.length, 1, 'delta removal count');
    check(delta.removed[0].client, 4, 'delta removal client');
    check(delta.removed[0].win, 10, 'delta removal win');

    check(parseProxyTagFrame('{not json') === null, true,
        'malformed frame ignored');
    check(parseProxyTagFrame(JSON.stringify({
        version: 99,
        proxy_pid: 1,
        entries: [],
    })) === null, true, 'unsupported frame version ignored');
    check(parseProxyTagFrame(JSON.stringify({
        version: 1,
        entries: [],
    })) === null, true, 'frame without proxy pid ignored');

    const cache = new ProxyTagCache();
    check(cache.applyFrame(full), true, 'cache accepts full frame');
    check(cache.entriesFor(321).length, 2, 'cache full entries');
    check(cache.hasProxy(321), true, 'cache proxy present');
    check(cache.applyFrame(full), false, 'cache ignores identical full frame');
    check(cache.applyFrame(delta), true, 'cache accepts delta frame');
    const updated = cache.entriesFor(321);
    check(updated.length, 1, 'cache delta removes entry');
    check(updated[0].win, 9, 'cache delta keeps changed entry');
    check(updated[0].title, 'Renamed', 'cache delta updates title');
    checkArray(updated[0].geometry, [0, 0, 500, 300],
        'cache delta updates geometry');
    check(cache.applyFrame({
        ...delta,
        entries: [],
        removed: [],
    }), false, 'cache ignores empty delta');
    check(cache.removeProxy(321), true, 'cache disconnect cleanup');
    check(cache.entriesFor(321).length, 0, 'cache entries cleared');
    check(cache.hasProxy(321), false, 'cache proxy removed');
    check(cache.snapshot().length, 0, 'cache snapshot cleared');

    const snapshots = [
        {key: 's1', order: 1, pid: 321, appIds: ['Org.Example.App'],
            title: 'Example Window', width: 420, height: 260},
        {key: 's2', order: 2, pid: 321, appIds: ['org.example.app'],
            appIdsLower: ['org.example.app'], title: 'Renamed',
            width: 500, height: 300},
    ];
    const snapshotMatch = matchProxyTags(delta.entries, snapshots);
    check(snapshotMatch.get('s2'), 'ssd-frame:ssd',
        'snapshot with cached normalized app id matches');
    check(snapshotMatch.has('s1'), false,
        'renamed snapshot no longer matches old title');
}

// Accelerator labels resolved by Meta.prefs_get_keybinding_label() split into
// keysym names for virtual-keyboard replay.
{
    const left = parseAccelerator('<Super>Left');
    checkArray(left.modifiers, ['Super_L'], 'Super modifier keysym');
    check(left.key, 'Left', 'Left key name');
    const combo = parseAccelerator('<Super><Shift>Right');
    checkArray(combo.modifiers, ['Super_L', 'Shift_L'],
        'combined modifiers keep label order');
    check(combo.key, 'Right', 'Right key name');
    const aliases = parseAccelerator('<Ctrl><Alt>space');
    checkArray(aliases.modifiers, ['Control_L', 'Alt_L'],
        'modifier aliases map to left keysyms');
    check(aliases.key, 'space', 'space key name');
    const plain = parseAccelerator('F10');
    checkArray(plain.modifiers, [], 'plain key has no modifiers');
    check(plain.key, 'F10', 'function key name');
    check(parseAccelerator('<Super><Super>Left').modifiers.length, 1,
        'duplicate modifier collapsed');
    check(parseAccelerator(null), null, 'null accelerator');
    check(parseAccelerator(''), null, 'empty accelerator');
    check(parseAccelerator('disabled'), null, 'disabled accelerator');
    check(parseAccelerator('<Super>'), null, 'modifier without a key');
    check(parseAccelerator('<Super'), null, 'unterminated modifier');
    check(parseAccelerator('<Super><Unknown>Left'), null,
        'unknown modifier rejected');
    check(parseAccelerator('<Super>Left>'), null,
        'stray angle bracket rejected');
}

console.log(`compat: ${checks} checks passed`);
