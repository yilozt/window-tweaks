// Pure shader-uniform helpers used by render.js and plain gjs tests.
// No GI imports: the declaration rewrite and component names live here.

const VECTOR_SUFFIXES = Object.freeze({
    2: Object.freeze(['x', 'y']),
    3: Object.freeze(['x', 'y', 'z']),
    4: Object.freeze(['x', 'y', 'z', 'w']),
});

const UNIFORM_LINE_RE =
    /^(\s*)uniform\s+(?:(?:lowp|mediump|highp)\s+)?(float|vec([234]))\s+([A-Za-z_]\w*)\s*;\s*(\/\/.*?)?\s*$/;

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
 */
export function rewriteUniformDeclarations(declarations, {scalar = true} = {}) {
    const lines = String(declarations ?? '').split('\n');
    const output = [];
    const layout = new Map();
    for (const line of lines) {
        const match = line.match(UNIFORM_LINE_RE);
        if (!match) {
            output.push(line);
            continue;
        }
        const [, indent, type, vectorSize, name, rawComment] = match;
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
