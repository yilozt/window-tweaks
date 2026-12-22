// Pure shader-uniform helpers used by render.js and plain gjs tests.
// Runtime: none (pure). No GI imports: the declaration rewrite, validation and
// component names live here.

const VECTOR_SUFFIXES = Object.freeze({
    2: Object.freeze(['x', 'y']),
    3: Object.freeze(['x', 'y', 'z']),
    4: Object.freeze(['x', 'y', 'z', 'w']),
});

const UNIFORM_LINE_RE =
    /^(\s*)uniform\s+(?:(?:lowp|mediump|highp)\s+)?(float|vec([234]))\s+([A-Za-z_]\w*)\s*;\s*(\/\/.*?)?\s*$/;
const UNIFORM_START_RE = /^\s*uniform\b/;

function unsupportedUniformError(line) {
    return new Error(
        `unsupported shader uniform declaration: ${line.trim()}`);
}

/** Scalar uniform names that hold the components of a vector uniform. */
export function uniformComponentNames(name, size) {
    const suffixes = VECTOR_SUFFIXES[size];
    if (!suffixes)
        return [name];
    return suffixes.map(suffix => `${name}_${suffix}`);
}

/**
 * Rewrite vector uniform declarations into scalar uniforms plus a macro.
 * With `scalar: false` the declarations are left untouched.
 *
 * Every `uniform` declaration line must use a supported format: scalar
 * `float` or vector `vec2`/`vec3`/`vec4`. Unknown formats throw instead of
 * being copied through without a layout entry, which would silently upload
 * through the wrong path.
 */
export function rewriteUniformDeclarations(declarations, {scalar = true} = {}) {
    const lines = String(declarations ?? '').split('\n');
    const output = [];
    const layout = new Map();
    for (const line of lines) {
        const match = line.match(UNIFORM_LINE_RE);
        if (!match) {
            if (UNIFORM_START_RE.test(line))
                throw unsupportedUniformError(line);
            output.push(line);
            continue;
        }
        const [, indent, type, vectorSize, name, rawComment] = match;
        if (layout.has(name))
            throw new Error(`duplicate shader uniform declaration: ${name}`);
        const size = vectorSize ? Number(vectorSize) : 1;
        const isVector = size > 1;
        const components = isVector && scalar
            ? uniformComponentNames(name, size)
            : [name];
        layout.set(name, {
            type,
            size,
            scalar: isVector && scalar,
            components,
        });
        if (!scalar || !isVector) {
            output.push(line);
            continue;
        }
        for (const component of components)
            output.push(`${indent}uniform float ${component};`);
        const comment = (rawComment ?? '').trim();
        const macro = `#define ${name} vec${size}(${components.join(', ')})`;
        output.push(comment ? `${macro} ${comment}` : macro);
    }
    return {
        declarations: output.join('\n'),
        layout,
    };
}

/**
 * Verify that every uniform declaration in a shader source is represented in
 * the parsed layout. createSnippet() calls this before creating Cogl.Snippet
 * so an unparsed declaration can never reach the uniform upload path.
 */
export function validateUniformDeclarations(declarations, layout) {
    const lines = String(declarations ?? '').split('\n');
    let count = 0;
    for (const line of lines) {
        if (!UNIFORM_START_RE.test(line))
            continue;
        const match = line.match(UNIFORM_LINE_RE);
        if (!match)
            throw unsupportedUniformError(line);
        const name = match[4];
        if (!layout?.has?.(name)) {
            throw new Error(
                `shader uniform ${name} was not parsed into the layout`);
        }
        count++;
    }
    return count;
}

/** Map one logical uniform value to its scalar upload names and values. */
export function scalarUniformUploads(layout, name, values = []) {
    const entry = layout?.get?.(name);
    if (!entry)
        return [];
    const list = Array.isArray(values) ? values : [values];
    if (entry.size === 1) {
        return [{
            name: entry.components[0],
            value: Number(list[0]) || 0,
        }];
    }
    return entry.components.map((component, index) => ({
        name: component,
        value: Number(list[index]) || 0,
    }));
}

/** Environment variable that forces the scalar uniform path for testing. */
export const FORCE_SCALAR_ENV = 'SSD_FRAME_FORCE_SCALAR_UNIFORMS';

/** Whether an environment value forces the scalar uniform path. */
export function forceScalarUniforms(value) {
    return value === '1';
}

/** Whether the scalar uniform path should be used. */
export function resolveScalarUniforms(caps, force = false) {
    return Boolean(force) || !caps?.coglUniformArrays;
}
