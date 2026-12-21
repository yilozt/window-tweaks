// Runtime compatibility layer exports.
//
// prefs.js is intentionally not re-exported here: the preferences process
// must not import the Shell runtime version module or anything depending on it.

export * from './version.js';
export {CAPS, SHELL_VERSION} from './runtime.js';
export * from './shell.js';
export * from './window.js';
export * from './tags.js';
export * from './ui.js';
export * from './render.js';
