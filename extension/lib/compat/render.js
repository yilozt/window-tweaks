// Cogl shader snippet and uniform upload compatibility.
//
// Cogl.Pipeline.set_uniform_float has broken GI annotations on 46-47,
// 48.0-48.5 and 49.0. On those versions vector uniform declarations are
// rewritten to scalar uniforms plus macros and uploaded with set_uniform_1f.
// Newer versions keep the direct vector upload path.

import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';

import {CAPS} from './runtime.js';
import {
    FORCE_SCALAR_ENV,
    forceScalarUniforms,
    resolveScalarUniforms,
    rewriteUniformDeclarations,
    scalarUniformUploads,
} from './renderPure.js';

const FORCE_SCALAR_UNIFORMS =
    forceScalarUniforms(GLib.getenv(FORCE_SCALAR_ENV));

/**
 * Create a shader snippet with version-appropriate uniform uploads.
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
    const rewritten = rewriteUniformDeclarations(declarations, {scalar});
    const snippet = Cogl.Snippet.new(hook, rewritten.declarations, code);
    const locations = new WeakMap();

    const getLocation = (pipeline, name) => {
        let cache = locations.get(pipeline);
        if (!cache) {
            cache = new Map();
            locations.set(pipeline, cache);
        }
        if (cache.has(name))
            return cache.get(name);
        const location = pipeline.get_uniform_location(name);
        cache.set(name, location);
        return location;
    };

    const setUniform = (pipeline, name, values) => {
        if (!pipeline)
            return;
        if (scalar) {
            const uploads = scalarUniformUploads(rewritten.layout, name,
                values);
            if (uploads.length === 0) {
                const location = getLocation(pipeline, name);
                if (location >= 0)
                    pipeline.set_uniform_1f(location,
                        Number(values?.[0] ?? 0) || 0);
                return;
            }
            for (const upload of uploads) {
                const location = getLocation(pipeline, upload.name);
                if (location >= 0)
                    pipeline.set_uniform_1f(location, upload.value);
            }
            return;
        }
        const location = getLocation(pipeline, name);
        if (location < 0)
            return;
        const list = values ?? [];
        pipeline.set_uniform_float(location, list.length, 1, list);
    };

    return {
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
}
