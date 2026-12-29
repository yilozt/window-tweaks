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
import {createStageInputTracker}
    from '../extension/lib/compat/stageInputPure.js';
import {mapBoxLayoutProps} from '../extension/lib/compat/layoutPure.js';
import {buildChromeStrips}
    from '../extension/lib/chrome/chromeStrips.js';
import {
    contentInterior,
    contentOutsideRects,
    contentStripLayout,
    stripRefreshPlan,
} from '../extension/lib/chrome/contentInterior.js';
import {parseAccelerator} from '../extension/lib/compat/keyboardPure.js';
import {
    CONTINUOUS_RADIUS_SCALE,
    CORNER_STYLES,
    SQUIRCLE_RADIUS_SCALE,
    normalizeCornerStyle,
    scaleCornerRadii,
    usesImplicitCornerShape,
} from '../extension/lib/core/cornerStyle.js';
import {DECORATION_SHADERS} from '../extension/lib/chrome/decorationShader.js';
import {SURFACE_SHADERS} from '../extension/lib/chrome/surfaceShader.js';
import {TOP_SAMPLE_REDUCE_SHADER}
    from '../extension/lib/chrome/topSampleShader.js';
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

// Corner shape radius scaling keeps switching shapes visually comparable.
{
    checkArray(scaleCornerRadii([4, 6, 16, 20], 'round'),
        [4, 6, 16, 20], 'round radii unchanged');
    checkArray(scaleCornerRadii([4, 6, 16, 20], 'squircle'),
        [4 * SQUIRCLE_RADIUS_SCALE, 6 * SQUIRCLE_RADIUS_SCALE,
            16 * SQUIRCLE_RADIUS_SCALE, 20 * SQUIRCLE_RADIUS_SCALE],
        'squircle radii scaled');
    checkArray(scaleCornerRadii([15], 'squircle'),
        [15 * SQUIRCLE_RADIUS_SCALE], 'single squircle radius');
    checkArray(scaleCornerRadii([4, 6, 16, 20], 'continuous'),
        [4 * CONTINUOUS_RADIUS_SCALE, 6 * CONTINUOUS_RADIUS_SCALE,
            16 * CONTINUOUS_RADIUS_SCALE, 20 * CONTINUOUS_RADIUS_SCALE],
        'continuous radii scaled');
    checkArray(scaleCornerRadii([-4, 0, 8], 'squircle'),
        [0, 0, 8 * SQUIRCLE_RADIUS_SCALE], 'negative radius clamps to zero');
    check(normalizeCornerStyle('continuous'), 'continuous',
        'continuous corner style is valid');
    check(normalizeCornerStyle('unknown'), 'round',
        'unknown corner style falls back to round');
    check(usesImplicitCornerShape('round'), false,
        'round corners keep the CSS circular mask');
    check(usesImplicitCornerShape('squircle') &&
        usesImplicitCornerShape('continuous'), true,
        'implicit corner shapes own the titlebar mask');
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
        'x11Decorations',
        'coglUniformArrays',
        'externalConstraint',
        'nativeCursor',
    ];
    const expected = [
        ['46', false, false, false, false, false, false, true, false, false, false],
        ['47', true, true, false, false, false, false, true, false, false, false],
        ['48.0', true, true, true, false, false, false, true, false, false, false],
        ['48.5', true, true, true, false, false, false, true, false, false, false],
        ['48.6', true, true, true, false, false, false, true, true, false, false],
        ['48.9', true, true, true, false, false, false, true, true, false, false],
        ['49.0', true, true, true, true, true, true, true, false, false, false],
        ['49.1', true, true, true, true, true, true, true, true, false, false],
        ['50', true, true, true, true, true, true, true, true, true, true],
        ['51', true, true, true, true, true, true, true, true, true, true],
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

    for (const style of CORNER_STYLES) {
        checkShaderSource(`decoration shader[${style}]`,
            DECORATION_SHADERS[style], [
                ['actorSize', 2],
                ['windowOffset', 2],
                ['windowSize', 2],
                ['radii', 4],
                ['fboMap', 4],
                ['texelScale', 1],
            ]);
    }
    for (const style of CORNER_STYLES) {
        checkShaderSource(`surface shader[${style}]`,
            SURFACE_SHADERS[style], [
                ['actorSize', 2],
                ['radii', 4],
                ['fillColor', 4],
                ['borderColor', 4],
                ['borderWidth', 1],
                ['separatorColor', 4],
                ['separatorHeight', 1],
                ['shadowColor', 4],
                ['shadowShape', 4],
                ['texelScale', 1],
                ['paintOpacity', 1],
                ['sampledFillMode', 1],
            ]);
    }
    checkShaderSource('top sample reduce shader', TOP_SAMPLE_REDUCE_SHADER, [
        ['captureSize', 2],
        ['hasPrevious', 1],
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
    for (const style of CORNER_STYLES) {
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
            checkShaderSource(`window chrome shader[${style}][${count}]`,
                WINDOW_CHROME_SHADERS[style][count], expected);
        }
    }
}

// Window chrome ring strips: split top/bottom bands still cover every
// shadow/outline fragment exactly once and skip the straight-edge interior.
{
    const rectArea = r => (r[2] - r[0]) * (r[3] - r[1]);
    const overlaps = (a, b) => Math.min(a[2], b[2]) > Math.max(a[0], b[0]) &&
        Math.min(a[3], b[3]) > Math.max(a[1], b[1]);
    const covered = (rects, x, y) => rects.some(r =>
        x >= r[0] && x < r[2] && y >= r[1] && y < r[3]);
    const clampRadii = (width, height, pads, radii) => {
        const limit = Math.max(0, Math.min(width - pads.left - pads.right,
            height - pads.top - pads.bottom)) / 2;
        return radii.map(value => Math.min(Math.max(value ?? 0, 0), limit));
    };
    const oldStrips = (width, height, pads, radii, outlineWidth) => {
        const outline = Math.ceil(outlineWidth) + 1;
        const clamped = clampRadii(width, height, pads, radii);
        const topInside = Math.max(outline, clamped[0], clamped[1]);
        const bottomInside = Math.max(outline, clamped[2], clamped[3]);
        const topH = Math.min(height, pads.top + topInside);
        const bottomH = Math.min(height - topH,
            pads.bottom + bottomInside);
        const middleTop = topH;
        const middleBottom = height - bottomH;
        const middleHeight = middleBottom - middleTop;
        const leftW = Math.min(width, pads.left + outline);
        const rightW = Math.min(width - leftW, pads.right + outline);
        const rects = [];
        if (topH > 0)
            rects.push([0, 0, width, topH]);
        if (bottomH > 0)
            rects.push([0, height - bottomH, width, height]);
        if (middleHeight > 0 && leftW > 0)
            rects.push([0, middleTop, leftW, middleBottom]);
        if (middleHeight > 0 && rightW > 0)
            rects.push([width - rightW, middleTop, width, middleBottom]);
        return {rects, topH, bottomH, outline};
    };
    const validate = (label, width, height, pads, radii, outlineWidth,
        {grid = false, mergeSquare = false} = {}) => {
        const rects = buildChromeStrips(width, height, pads, radii,
            outlineWidth);
        const old = oldStrips(width, height, pads, radii, outlineWidth);
        assert(rects.length > 0, `${label} has strips`);
        for (const rect of rects) {
            assert(rect.length === 4 &&
                rect.every(Number.isFinite), `${label} finite rect`);
            assert(rect[0] >= 0 && rect[1] >= 0 &&
                rect[2] <= width && rect[3] <= height &&
                rect[2] > rect[0] && rect[3] > rect[1],
            `${label} rect inside actor`);
        }
        for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
                assert(!overlaps(rects[i], rects[j]),
                    `${label} strips do not overlap`);
            }
        }
        const newArea = rects.reduce((sum, r) => sum + rectArea(r), 0);
        const oldArea = old.rects.reduce((sum, r) => sum + rectArea(r), 0);
        assert(newArea <= oldArea, `${label} does not add area`);
        if (mergeSquare)
            check(rects.length, 4, `${label} square keeps four strips`);
        const outline = Math.ceil(outlineWidth) + 1;
        const winW = width - pads.left - pads.right;
        const winH = height - pads.top - pads.bottom;
        const clamped = clampRadii(width, height, pads, radii);
        if (grid) {
            if (width >= 120 && !mergeSquare)
                assert(newArea < oldArea,
                    `${label} trims straight interior`);
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    let count = 0;
                    for (const r of rects) {
                        if (x >= r[0] && x < r[2] &&
                            y >= r[1] && y < r[3])
                            count++;
                    }
                    assert(count <= 1, `${label} single coverage`);
                    const was = covered(old.rects, x, y);
                    if (count === 1 && !was)
                        assert(false, `${label} strip outside old ring`);
                    if (was && count === 0) {
                        const localX = x + 0.5 - pads.left;
                        const localY = y + 0.5 - pads.top;
                        const topBand = y + 0.5 < old.topH;
                        const bottomBand =
                            y + 0.5 > height - old.bottomH;
                        if (topBand) {
                            assert(localY > outline &&
                                localX >= Math.max(outline, clamped[0]) &&
                                localX <= winW -
                                    Math.max(outline, clamped[1]),
                            `${label} top trim only interior`);
                        } else if (bottomBand) {
                            assert(localY < winH - outline &&
                                localX >= Math.max(outline, clamped[3]) &&
                                localX <= winW -
                                    Math.max(outline, clamped[2]),
                            `${label} bottom trim only interior`);
                        } else {
                            assert(false,
                                `${label} side strip lost a fragment`);
                        }
                    }
                }
            }
        }
        return {rects, old, newArea, oldArea};
    };

    const pads = {left: 25, right: 25, top: 25, bottom: 25};
    const rounded = validate('rounded chrome', 800, 600, pads,
        [16, 16, 16, 16], 2);
    check(rounded.rects.length, 8, 'rounded chrome splits top and bottom');
    assert(rounded.newArea < rounded.oldArea * 0.85,
        'rounded chrome trims a measurable share of fragments');
    assert(covered(rounded.rects, 1, 1), 'top-left outer shadow kept');
    assert(covered(rounded.rects, 798, 598),
        'bottom-right outer shadow kept');
    assert(covered(rounded.rects, 26, 26),
        'top-left rounded corner square kept');
    assert(covered(rounded.rects, 26, 300),
        'left outline band kept');
    assert(covered(rounded.rects, 400, 26),
        'top outline band kept');
    assert(covered(rounded.rects, 400, 574),
        'bottom outline band kept');
    assert(!covered(rounded.rects, 400, 32),
        'straight top interior beyond outline is skipped');
    assert(!covered(rounded.rects, 400, 567),
        'straight bottom interior beyond outline is skipped');

    validate('large corner radii', 160, 120,
        {left: 20, right: 18, top: 24, bottom: 22}, [26, 20, 18, 26], 3,
        {grid: true});
    validate('asymmetric radii', 120, 90,
        {left: 12, right: 16, top: 10, bottom: 14}, [4, 18, 0, 14], 2,
        {grid: true});
    validate('small clamped window', 40, 30,
        {left: 10, right: 10, top: 10, bottom: 10}, [16, 16, 16, 16], 2,
        {grid: true});
    validate('outline wider than radius', 120, 90,
        {left: 8, right: 8, top: 8, bottom: 8}, [2, 2, 2, 2], 4,
        {grid: true, mergeSquare: true});
    validate('square chrome', 120, 90,
        {left: 8, right: 8, top: 8, bottom: 8}, [0, 0, 0, 0], 2,
        {mergeSquare: true});
    const noOutline = buildChromeStrips(40, 30,
        {left: 0, right: 0, top: 0, bottom: 0}, [0, 0, 0, 0], 0);
    assert(noOutline.length > 0, 'outline band still emits strips');

    // Short windows clamp the corner radii to half the window extent, so the
    // top corner square cannot consume the bottom outline band.
    const shortWidth = 80;
    const shortHeight = 13;
    const shortOutlineWidth = 2;
    const shortPads = {left: 0, right: 0, top: 0, bottom: 0};
    const shortRects = buildChromeStrips(shortWidth, shortHeight, shortPads,
        [12, 12, 12, 12], shortOutlineWidth);
    assert(shortRects.length > 0, 'short window has chrome strips');
    const shortOutline = Math.ceil(shortOutlineWidth) + 1;
    for (const rect of shortRects) {
        assert(rect.length === 4 && rect.every(Number.isFinite) &&
            rect[0] >= 0 && rect[1] >= 0 &&
            rect[2] <= shortWidth && rect[3] <= shortHeight &&
            rect[2] > rect[0] && rect[3] > rect[1],
        'short window strip inside actor');
    }
    for (let i = 0; i < shortRects.length; i++) {
        for (let j = i + 1; j < shortRects.length; j++) {
            assert(!overlaps(shortRects[i], shortRects[j]),
                'short window strips do not overlap');
        }
    }
    for (let y = 0; y < shortHeight; y++) {
        for (let x = 0; x < shortWidth; x++) {
            const onOutline = x < shortOutline ||
                x >= shortWidth - shortOutline ||
                y < shortOutline ||
                y >= shortHeight - shortOutline;
            if (onOutline)
                assert(covered(shortRects, x, y),
                    `short window outline covered at ${x},${y}`);
        }
    }
    const shortLimit = shortHeight / 2;
    assert(shortRects.some(rect => rect[1] === 0),
        'short window keeps the top band');
    assert(shortRects.some(rect => rect[3] === shortHeight),
        'short window keeps the bottom band');
    for (const rect of shortRects) {
        if (rect[1] === 0)
            assert(rect[3] <= shortLimit,
                'short window top band cannot consume the actor height');
        if (rect[3] === shortHeight)
            assert(rect[1] >= shortLimit,
                'short window bottom band cannot consume the actor height');
    }
    assert(!covered(shortRects, 40, 6),
        'short window leaves its straight interior unshaded');
}

// Rounded content interior: local damage inside the fully opaque rectangle
// bypasses the mask, while the exterior cover rejects clips that touch a
// rounded edge or corner at integer and fractional scales.
{
    const interior = contentInterior(0, 0, 640, 400, [0, 0, 12, 12], 1);
    checkArray([interior.x1, interior.y1, interior.x2, interior.y2],
        [14, 2, 626, 386], 'content interior trims radius and antialias');
    const fractional = contentInterior(0, 0, 640, 400, [0, 0, 12, 12],
        0.95);
    checkArray([fractional.x1, fractional.y1, fractional.x2,
        fractional.y2], [14, 2, 626, 386],
    'content interior uses ceil(0.5/scale) margin');
    const coarse = contentInterior(0, 0, 640, 400, [0, 0, 12, 12], 0.1);
    check(coarse.x1, 18, 'low texel scale widens the interior margin');
    const asym = contentInterior(5, 7, 200, 120, [4, 18, 0, 14], 1);
    checkArray([asym.x1, asym.y1, asym.x2, asym.y2],
        [21, 27, 185, 111], 'asymmetric interior uses each side max radius');
    check(contentInterior(0, 0, 8, 8, [4, 4, 4, 4], 1), null,
        'tiny rounded window has no interior');
    check(contentOutsideRects(0, 0, 0, 1, 100, 100,
        {x1: 0, y1: 0, x2: 1, y2: 1}).length, 0,
    'invalid scale has no outside cover');

    const rectArea = r => (r[2] - r[0]) * (r[3] - r[1]);
    const overlaps = (a, b) => Math.min(a[2], b[2]) > Math.max(a[0], b[0]) &&
        Math.min(a[3], b[3]) > Math.max(a[1], b[1]);
    const validate = (label, ox, oy, sx, sy, width, height, radii,
        texelScale) => {
        const inner = contentInterior(0, 0, width, height, radii,
            texelScale);
        assert(inner, `${label} has interior`);
        const rects = contentOutsideRects(ox, oy, sx, sy, width, height,
            inner);
        assert(rects.length > 0, `${label} has outside cover`);
        for (let i = 0; i < rects.length; i++) {
            assert(rects[i].length === 4 &&
                rects[i].every(Number.isInteger),
            `${label} outside rect is integral`);
            for (let j = i + 1; j < rects.length; j++)
                assert(!overlaps(rects[i], rects[j]),
                    `${label} outside rects do not overlap`);
        }
        const inside = (r, x, y) => x >= r[0] && x < r[2] &&
            y >= r[1] && y < r[3];
        const actorLeft = Math.floor(ox);
        const actorTop = Math.floor(oy);
        const actorRight = Math.ceil(ox + sx * width);
        const actorBottom = Math.ceil(oy + sy * height);
        const innerLeft = Math.ceil(ox + sx * inner.x1);
        const innerTop = Math.ceil(oy + sy * inner.y1);
        const innerRight = Math.floor(ox + sx * inner.x2);
        const innerBottom = Math.floor(oy + sy * inner.y2);
        assert(innerLeft >= actorLeft && innerTop >= actorTop &&
            innerRight <= actorRight && innerBottom <= actorBottom,
        `${label} interior stays inside actor`);
        for (let y = actorTop; y < actorBottom; y += 3) {
            for (let x = actorLeft; x < actorRight; x += 3) {
                const inInterior = x >= innerLeft && x < innerRight &&
                    y >= innerTop && y < innerBottom;
                const outside = rects.filter(r => inside(r, x, y)).length;
                if (inInterior)
                    assert(outside === 0,
                        `${label} interior point is not outside`);
                else
                    assert(outside === 1,
                        `${label} outside pixel covered once`);
            }
        }
        const actorArea = (actorRight - actorLeft) *
            (actorBottom - actorTop);
        const innerArea = (innerRight - innerLeft) *
            (innerBottom - innerTop);
        const total = rects.reduce((sum, r) => sum + rectArea(r), 0);
        assert(total > 0 && total === actorArea - innerArea,
            `${label} outside cover matches exterior area`);
    };
    validate('integer content clip', 0, 0, 1, 1, 640, 400,
        [0, 0, 12, 12], 1);
    validate('fractional content clip', 335, 224.4, 0.95, 0.95, 640, 400,
        [0, 0, 12, 12], 0.95);
    validate('rounded content clip', 40.25, 30.75, 1.25, 1.25, 320, 200,
        [16, 18, 12, 20], 1.25);

    // Rim partition: the corners stay in cached strips and the opaque middle
    // is one direct rectangle so the actor paints only once into the target.
    const validateLayout = (label, opts) => {
        const layout = contentStripLayout(opts);
        assert(layout, `${label} has a strip layout`);
        assert(layout.strips.length > 0, `${label} has strips`);
        if (layout.direct)
            assert(layout.strips.length >= 2 ||
                layout.strips.some(strip => strip.id === 'all'),
            `${label} has partition strips`);
        for (const strip of layout.strips) {
            assert(strip.widthPx > 0 && strip.heightPx > 0 &&
                Number.isInteger(strip.widthPx) &&
                Number.isInteger(strip.heightPx),
            `${label} strip is on the pixel grid`);
            assert(strip.x2 > strip.x1 && strip.y2 > strip.y1,
                `${label} strip has actor bounds`);
        }
        for (let i = 0; i < layout.strips.length; i++) {
            for (let j = i + 1; j < layout.strips.length; j++) {
                const a = layout.strips[i];
                const b = layout.strips[j];
                const overlap = Math.min(a.x2, b.x2) > Math.max(a.x1, b.x1) &&
                    Math.min(a.y2, b.y2) > Math.max(a.y1, b.y1);
                assert(!overlap, `${label} strips do not overlap`);
            }
        }
        const direct = layout.direct;
        assert(direct === null || !Array.isArray(direct),
            `${label} has one direct rectangle`);
        if (direct) {
            assert(direct.x2 > direct.x1 && direct.y2 > direct.y1,
                `${label} direct rect has actor bounds`);
            for (const strip of layout.strips) {
                const overlap = Math.min(direct.x2, strip.x2) >
                    Math.max(direct.x1, strip.x1) &&
                    Math.min(direct.y2, strip.y2) >
                    Math.max(direct.y1, strip.y1);
                assert(!overlap,
                    `${label} direct rect does not overlap a strip`);
            }
            const byId = new Map(layout.strips.map(strip =>
                [strip.id, strip]));
            const top = byId.get('top');
            const bottom = byId.get('bottom');
            const left = byId.get('left');
            const right = byId.get('right');
            assert(top && bottom && left && right,
                `${label} has four rim strips`);
            assert(top.y2 === direct.y1,
                `${label} top strip meets direct rect`);
            assert(bottom.y1 === direct.y2,
                `${label} bottom strip meets direct rect`);
            assert(left.x2 === direct.x1,
                `${label} left strip meets direct rect`);
            assert(right.x1 === direct.x2,
                `${label} right strip meets direct rect`);
        }
        return layout;
    };
    const stripBase = (dx, dy, left = 0, top = 0) => ({
        offsetX: 0, offsetY: 0, width: 640, height: 400,
        radii: [16, 16, 16, 16], texelScale: Math.min(dx, dy),
        densityX: dx, densityY: dy, baseLeft: left, baseTop: top,
    });
    const windowCoverage = (layout, width, height) => {
        const rects = [...layout.strips,
            ...(layout.direct ? [layout.direct] : [])];
        let missed = 0;
        let doubled = 0;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const px = x + 0.5;
                const py = y + 0.5;
                let hits = 0;
                for (const rect of rects) {
                    if (px >= rect.x1 && px < rect.x2 &&
                        py >= rect.y1 && py < rect.y2)
                        hits++;
                }
                if (hits === 0)
                    missed++;
                else if (hits > 1)
                    doubled++;
            }
        }
        return {missed, doubled};
    };
    const targetCoverage = (layout, opts) => {
        const baseLeft = opts.baseLeft ?? 0;
        const baseTop = opts.baseTop ?? 0;
        const dx = opts.densityX;
        const dy = opts.densityY;
        const minX = Math.floor((opts.offsetX - baseLeft) * dx);
        const maxX = Math.ceil((opts.offsetX + opts.width - baseLeft) * dx);
        const minY = Math.floor((opts.offsetY - baseTop) * dy);
        const maxY = Math.ceil((opts.offsetY + opts.height - baseTop) * dy);
        const rects = [...layout.strips,
            ...(layout.direct ? [layout.direct] : [])];
        let missed = 0;
        let doubled = 0;
        for (let ty = minY; ty < maxY; ty++) {
            const ay = baseTop + (ty + 0.5) / dy;
            if (ay < opts.offsetY || ay >= opts.offsetY + opts.height)
                continue;
            for (let tx = minX; tx < maxX; tx++) {
                const ax = baseLeft + (tx + 0.5) / dx;
                if (ax < opts.offsetX || ax >= opts.offsetX + opts.width)
                    continue;
                let hits = 0;
                for (const rect of rects) {
                    if (ax >= rect.x1 && ax < rect.x2 &&
                        ay >= rect.y1 && ay < rect.y2)
                        hits++;
                }
                if (hits === 0)
                    missed++;
                else if (hits > 1)
                    doubled++;
            }
        }
        return {missed, doubled};
    };
    const integerLayout = validateLayout('integer strip layout',
        stripBase(1, 1, 0, 0));
    check(integerLayout.strips.map(strip => strip.id).join(','),
        'left,right,top,bottom', 'integer layout caches four rim strips');
    assert(integerLayout.direct, 'integer layout has one direct interior');
    const integerCoverage = windowCoverage(integerLayout, 640, 400);
    check(`${integerCoverage.missed},${integerCoverage.doubled}`, '0,0',
        'integer rim strips and direct rect cover the window once');
    const asymmetricLayout = validateLayout('asymmetric corner layout', {
        ...stripBase(1, 1, 0, 0),
        width: 200, height: 120, radii: [4, 18, 0, 14],
    });
    const asymmetricCoverage = windowCoverage(asymmetricLayout, 200, 120);
    check(`${asymmetricCoverage.missed},${asymmetricCoverage.doubled}`,
        '0,0', 'asymmetric corner layout covers the window once');
    const fractionalLayout = validateLayout('fractional strip layout',
        stripBase(1.25, 1.25));
    check(fractionalLayout.strips.length, 4,
        'fractional layout caches four rim strips');
    assert(fractionalLayout.direct, 'fractional layout has one direct interior');
    const rimOpts = {
        offsetX: 0, offsetY: 0, width: 200, height: 120,
        radii: [4, 18, 12, 20], texelScale: 1.25,
        densityX: 1.25, densityY: 1.25, baseLeft: 0.3, baseTop: -0.7,
    };
    const rimLayout = validateLayout('fractional rim layout', rimOpts);
    const rimCoverage = targetCoverage(rimLayout, rimOpts);
    check(`${rimCoverage.missed},${rimCoverage.doubled}`, '0,0',
        'fractional rim layout covers the window once');
    const reservedOpts = {
        offsetX: 0, offsetY: 0, width: 640, height: 400,
        radii: [0, 0, 24, 24], texelScale: 1.5,
        densityX: 1.5, densityY: 1.5, baseLeft: 0.2, baseTop: 0.4,
    };
    const reservedLayout = validateLayout('reserved rim layout', reservedOpts);
    const reservedCoverage = targetCoverage(reservedLayout, reservedOpts);
    check(`${reservedCoverage.missed},${reservedCoverage.doubled}`, '0,0',
        'reserved bottom-corner layout covers the window once');
    const embeddedOpts = {
        offsetX: 0, offsetY: -31, width: 640, height: 431,
        radii: [16, 16, 16, 16], texelScale: 1,
        densityX: 1, densityY: 1, baseLeft: 0, baseTop: -31,
        boundsX: 0, boundsY: -31, actorWidth: 640, actorHeight: 431,
    };
    const embeddedLayout = validateLayout('embedded frame layout',
        embeddedOpts);
    const embeddedCoverage = targetCoverage(embeddedLayout, embeddedOpts);
    check(`${embeddedCoverage.missed},${embeddedCoverage.doubled}`, '0,0',
        'embedded frame layout covers the window once');
    const embeddedTop = embeddedLayout.strips.find(strip =>
        strip.id === 'top');
    assert(embeddedTop && embeddedTop.y1 < 0,
        'embedded frame top strip reaches above the client');
    const subpixelLayout = validateLayout('subpixel strip layout',
        stripBase(0.95, 0.95, 13.7, 21.3));
    check(subpixelLayout.strips.length, 4,
        'subpixel layout caches four rim strips');
    assert(subpixelLayout.direct, 'subpixel layout has one direct interior');
    const transformedLayout = validateLayout('transformed strip layout',
        stripBase(1, 1, 0.25, 0.75));
    check(transformedLayout.strips.length, 4,
        'transformed layout caches four rim strips');
    assert(transformedLayout.direct, 'transformed layout keeps interior');
    const tinyLayout = validateLayout('tiny strip layout', {
        offsetX: 0, offsetY: 0, width: 8, height: 8,
        radii: [4, 4, 4, 4], texelScale: 1,
        densityX: 1, densityY: 1, baseLeft: 0, baseTop: 0,
    });
    check(tinyLayout.direct, null, 'tiny layout has no direct interior');
    check(tinyLayout.strips.length, 1, 'tiny layout falls back to one strip');

    const shortLayout = validateLayout('short pixel-aligned layout', {
        offsetX: 0, offsetY: 0, width: 100, height: 30,
        radii: [16, 16, 16, 16], texelScale: 1,
        densityX: 1, densityY: 1, baseLeft: 0, baseTop: 0,
    });
    check(shortLayout.direct, null,
        'short pixel-aligned layout has no direct interior');
    check(shortLayout.strips.length, 1,
        'short pixel-aligned layout falls back to one strip');

    // A damaged clip only refreshes the strips it intersects; missing valid
    // strips are refreshed even for a clean paint, and a full redraw selects
    // every strip for the single-pass full-refresh path.
    const allIds = new Set(fractionalLayout.strips.map(strip => strip.id));
    const hitClip = clip => strip =>
        clip !== null && strip.x1 < clip.x2 && strip.x2 > clip.x1 &&
        strip.y1 < clip.y2 && strip.y2 > clip.y1;
    const centreClip = {
        x1: fractionalLayout.direct.x1 + 10,
        y1: fractionalLayout.direct.y1 + 10,
        x2: fractionalLayout.direct.x1 + 40,
        y2: fractionalLayout.direct.y1 + 40,
    };
    const centre = stripRefreshPlan(fractionalLayout.strips, allIds,
        hitClip(centreClip));
    assert(centre.ids.length === 0 && !centre.all,
        'a centre clip refreshes no strip');
    const bottomStrip = fractionalLayout.strips.find(strip =>
        strip.id === 'bottom');
    const bottomClip = {
        x1: bottomStrip.x1 + 100,
        y1: bottomStrip.y1 + 1,
        x2: bottomStrip.x1 + 140,
        y2: bottomStrip.y2 - 1,
    };
    const bottomOnly = stripRefreshPlan(fractionalLayout.strips, allIds,
        hitClip(bottomClip));
    assert(bottomOnly.ids.length === 1 &&
        bottomOnly.ids[0] === 'bottom' && !bottomOnly.all,
    'a bottom-edge clip refreshes only the bottom strip');
    const full = stripRefreshPlan(fractionalLayout.strips, allIds,
        () => true);
    assert(full.all && full.ids.length === fractionalLayout.strips.length,
        'a full redraw selects every strip');
    const partialValid = new Set(['left']);
    const missing = stripRefreshPlan(fractionalLayout.strips, partialValid,
        hitClip(centreClip));
    assert(missing.ids.length === fractionalLayout.strips.length - 1 &&
        !missing.ids.includes('left') && !missing.all,
    'missing valid strips refresh on a clean paint');
    const none = stripRefreshPlan([], allIds, () => true);
    assert(none.ids.length === 0 && !none.all,
        'empty strip layout refreshes nothing');
}

// Shader early-outs and loop-invariant hoists: interior fragments skip the
// analytic shadow, each layer pre-scales by 1/sigma once and skips the
// saturated erf axis, and the corner loop hoists its constant erf term and
// radius division.
for (const style of CORNER_STYLES) {
    for (let count = 0; count <= MAX_SHADOW_LAYERS; count++) {
        const source = WINDOW_CHROME_SHADERS[style][count];
        const code = source.code.replace(/\/\/.*$/gm, '');
        const declarations = source.declarations.replace(/\/\/.*$/gm, '');
        const label = `window chrome shader[${style}][${count}]`;
        if (count === 0) {
            assert(!/\bshadow\s*\(/.test(code),
                `${label} has no shadow pass`);
            continue;
        }
        assert(/inside\s*<\s*1\.0/.test(code),
            `${label} skips interior shadow`);
        assert(/float\s+invSigma\s*=\s*1\.0\s*\/\s*sigma\s*;/.test(declarations),
            `${label} pre-scales by sigma`);
        assert(!/\/\s*sigma\b/.test(declarations
            .replace(/float\s+invSigma\s*=\s*1\.0\s*\/\s*sigma\s*;/, '')),
        `${label} has no per-corner sigma division`);
        assert(/shadowX\s*=\s*-1\.0/.test(declarations) &&
            /shadowY\s*=\s*-1\.0/.test(declarations),
        `${label} skips saturated shadow axes`);
        assert(/float\s+invQr\s*=\s*1\.0\s*\/\s*qr\s*;/.test(declarations) &&
            /float\s+lower\s*=\s*0\.5\s*\*\s*erfApprox1/.test(declarations) &&
            !/erfRange/.test((declarations.match(
                /for \(int i = 0; i < 8; i\+\+\) \{[\s\S]*?\n    \}/) ??
                [''])[0]),
        `${label} hoists corner loop invariants`);
        for (const corner of ['x', 'y', 'z', 'w'])
            assert(new RegExp(`if\\s*\\(\\s*corners\\.${corner}\\s*>\\s*0\\.0\\s*\\)`)
                .test(declarations),
            `${label} skips square corner ${corner}`);
        assert(/INV_SQRT_2PI/.test(declarations),
            `${label} folds constants`);
        if (style === 'squircle') {
            assert(/inversesqrt\(max\(u6\.x \+ u6\.y/.test(declarations) &&
                /sqrt\(sqrt\(max\(1\.0 - t4/.test(declarations),
            `${label} uses the superellipse corner and arc`);
        }
        if (style === 'continuous') {
            assert(/inversesqrt\(max\(dot\(g, g\), 1e-12\)\)/.test(declarations) &&
                /inversesqrt\(max\(2\.0 \* a \* n/.test(declarations) &&
                /max\(sqrt\(disc\) - b, 0\.0\)/.test(declarations),
            `${label} uses the symmetric continuous corner and arc`);
        }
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

// X11 hovered-handle stage input tracking lifecycle.
{
    const calls = [];
    const errors = [];
    let x11 = true;
    const layout = {
        trackChrome(actor, params) {
            calls.push(`track:${actor.name}:${params.affectsInputRegion}`);
        },
        untrackChrome(actor) {
            calls.push(`untrack:${actor.name}`);
        },
    };
    const tracker = createStageInputTracker({
        getLayout: () => layout,
        isX11: () => x11,
        onError: (action, error) => errors.push(`${action}:${error.message}`),
    });
    const edge = {name: 'e'};
    const corner = {name: 'se'};
    const top = {name: 'n'};

    check(tracker.sync(edge), true, 'tracker tracks hovered handle on X11');
    checkArray(calls, ['track:e:true'], 'tracker marks hovered handle input');
    check(tracker.current(), edge, 'tracker remembers hovered handle');
    check(tracker.sync(edge), true, 'tracker keeps current handle tracked');
    checkArray(calls, ['track:e:true'], 'tracker does not retrack same handle');
    check(tracker.sync(corner), true, 'tracker switches to next handle');
    checkArray(calls, [
        'track:e:true', 'untrack:e', 'track:se:true',
    ], 'tracker untracks old handle before new one');
    check(tracker.release(edge), false, 'tracker ignores stale handle release');
    checkArray(calls, [
        'track:e:true', 'untrack:e', 'track:se:true',
    ], 'stale handle release leaves current tracking');
    check(tracker.release(corner), true, 'tracker releases hovered handle');
    check(tracker.current(), null, 'tracker clears released handle');
    checkArray(calls, [
        'track:e:true', 'untrack:e', 'track:se:true', 'untrack:se',
    ], 'release untracks hovered handle');

    x11 = false;
    check(tracker.sync(top), false, 'tracker ignores Wayland handles');
    check(tracker.current(), null, 'Wayland gate leaves no tracked handle');
    x11 = true;
    check(tracker.sync(top), true, 'tracker tracks after X11 gate');
    x11 = false;
    check(tracker.sync(top), false, 'tracker clears when X11 gate closes');
    check(tracker.current(), null, 'closing X11 gate clears tracking');

    const withoutLayout = createStageInputTracker({
        getLayout: () => ({}),
        isX11: () => true,
    });
    check(withoutLayout.sync(top), false, 'missing layout declines tracking');

    let failTrack = true;
    const failing = createStageInputTracker({
        getLayout: () => ({
            trackChrome() {
                if (failTrack)
                    throw new Error('track failed');
            },
            untrackChrome() {},
        }),
        isX11: () => true,
        onError: (action, error) => errors.push(`${action}:${error.message}`),
    });
    check(failing.sync(top), false, 'track failure is contained');
    check(failing.current(), null, 'track failure leaves no handle tracked');
    checkArray(errors, ['track:track failed'], 'track failure is reported');
    failTrack = false;
    check(failing.sync(top), true, 'tracker retries after a failed track');
    check(failing.release(top), true, 'tracker releases retried handle');

    const flaky = createStageInputTracker({
        getLayout: () => ({
            trackChrome() {},
            untrackChrome() {
                throw new Error('untrack failed');
            },
        }),
        isX11: () => true,
        onError: (action, error) => errors.push(`${action}:${error.message}`),
    });
    flaky.sync(top);
    check(flaky.release(top), false, 'untrack failure is contained');
    check(flaky.current(), null, 'untrack failure still clears state');
    checkArray(errors, [
        'track:track failed', 'release-untrack:untrack failed',
    ], 'untrack failure is reported');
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
