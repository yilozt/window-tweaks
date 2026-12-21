// Cogl shader snippet and uniform upload compatibility.
//
// Cogl.Pipeline.set_uniform_float has broken GI annotations on 46-47,
// 48.0-48.5 and 49.0. On those versions vector uniform declarations are
// rewritten to scalar uniforms plus macros and uploaded with set_uniform_1f.
// Newer versions keep the direct vector upload path.
//
// Snippet wrappers are shared for identical declarations/code/hook/scalar
// settings, so creating another window does not rewrite the declarations or
// create another Cogl.Snippet. Uniform location caches remain per pipeline.

import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';

import {CAPS} from './runtime.js';
import {
    FORCE_SCALAR_ENV,
    forceScalarUniforms,
    resolveScalarUniforms,
    rewriteUniformDeclarations,
} from './renderPure.js';

const FORCE_SCALAR_UNIFORMS =
    forceScalarUniforms(GLib.getenv(FORCE_SCALAR_ENV));
const MAX_CACHED_SNIPPETS = 32;
const snippetCache = new Map();

function locationFor(pipeline, cache, name) {
    let location = cache.get(name);
    if (location === undefined) {
        location = pipeline.get_uniform_location(name);
        cache.set(name, location);
    }
    return location;
}

/**
 * Create (or reuse) a shader snippet with version-appropriate uniform uploads.
 *
 * The returned object exposes `.snippet` (the Cogl.Snippet), `.declarations`,
 * `.layout`, `.scalar`, `.getLocation(pipeline, name)`,
 * `.setUniform(pipeline, name, values)`, `.addToPipeline(pipeline)` and
 * `.createPipeline(context)`.
 */
export function createSnippet({
    declarations = '',
    code = '',
    hook = Cogl.SnippetHook.FRAGMENT,
    scalar = resolveScalarUniforms(CAPS, FORCE_SCALAR_UNIFORMS),
} = {}) {
    const key = `${scalar ? 1 : 0}\0${hook}\0${declarations}\0${code}`;
    const cached = snippetCache.get(key);
    if (cached)
        return cached;

    const rewritten = rewriteUniformDeclarations(declarations, {scalar});
    for (const entry of rewritten.layout.values()) {
        // Reuse the precomputed component array on every upload instead of
        // allocating upload descriptors in the per-frame path.
        entry.uploadNames = entry.components;
        entry.uploadCount = entry.components.length;
    }
    const snippet = Cogl.Snippet.new(hook, rewritten.declarations, code);
    const locations = new WeakMap();

    const getLocation = (pipeline, name) => {
        if (!pipeline)
            return -1;
        let cache = locations.get(pipeline);
        if (!cache) {
            cache = new Map();
            locations.set(pipeline, cache);
        }
        return locationFor(pipeline, cache, name);
    };

    const setUniform = (pipeline, name, values) => {
        if (!pipeline)
            return;
        const entry = rewritten.layout.get(name);
        if (scalar) {
            let cache = locations.get(pipeline);
            if (!cache) {
                cache = new Map();
                locations.set(pipeline, cache);
            }
            if (!entry) {
                const location = locationFor(pipeline, cache, name);
                if (location >= 0) {
                    const value = Array.isArray(values) ? values[0] : values;
                    pipeline.set_uniform_1f(location, Number(value ?? 0) || 0);
                }
                return;
            }
            const names = entry.uploadNames;
            if (entry.uploadCount === 1) {
                // Scalar fast path: no temporary array or descriptor object.
                const location = locationFor(pipeline, cache, names[0]);
                if (location >= 0) {
                    const value = Array.isArray(values) ? values[0] : values;
                    pipeline.set_uniform_1f(location, Number(value ?? 0) || 0);
                }
                return;
            }
            const list = Array.isArray(values) ? values : null;
            for (let i = 0; i < entry.uploadCount; i++) {
                const location = locationFor(pipeline, cache, names[i]);
                if (location < 0)
                    continue;
                const value = list ? list[i] : i === 0 ? values : undefined;
                pipeline.set_uniform_1f(location, Number(value ?? 0) || 0);
            }
            return;
        }
        let cache = locations.get(pipeline);
        if (!cache) {
            cache = new Map();
            locations.set(pipeline, cache);
        }
        const location = locationFor(pipeline, cache, name);
        if (location < 0)
            return;
        const list = values ?? [];
        pipeline.set_uniform_float(location, list.length, 1, list);
    };

    const wrapper = {
        snippet,
        declarations: rewritten.declarations,
        layout: rewritten.layout,
        scalar,
        getLocation,
        setUniform,
        addToPipeline(pipeline) {
            pipeline.add_snippet(snippet);
            return pipeline;
        },
        createPipeline(context) {
            const pipeline = Cogl.Pipeline.new(context);
            pipeline.add_snippet(snippet);
            return pipeline;
        },
    };
    if (snippetCache.size >= MAX_CACHED_SNIPPETS)
        snippetCache.delete(snippetCache.keys().next().value);
    snippetCache.set(key, wrapper);
    return wrapper;
}
