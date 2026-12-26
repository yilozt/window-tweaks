// Shell version parsing and the capability table shared by the compat layer.
// Runtime: none (pure). No GI or Shell imports, so tests can load it in plain
// gjs.

const VERSION_RE = /^(\d+(?:\.\d+)*)/;

/** Parse a dotted version into a frozen tuple of numeric segments. */
export function parseVersion(value) {
    if (Array.isArray(value)) {
        return Object.freeze(value.map(part =>
            Math.max(0, Math.trunc(Number(part) || 0))));
    }
    const text = String(value ?? '').trim();
    const match = text.match(VERSION_RE);
    if (!match)
        return Object.freeze([0]);
    return Object.freeze(match[1].split('.')
        .map(part => Number.parseInt(part, 10)));
}

function tupleOf(version) {
    return Array.isArray(version) ? version : parseVersion(version);
}

/** Compare two versions, padding missing segments with zero. */
export function compareVersions(a, b) {
    const left = tupleOf(a);
    const right = tupleOf(b);
    const length = Math.max(left.length, right.length);
    for (let i = 0; i < length; i++) {
        const l = left[i] ?? 0;
        const r = right[i] ?? 0;
        if (l !== r)
            return l < r ? -1 : 1;
    }
    return 0;
}

/** Whether `version` is at least `required`. */
export function versionAtLeast(version, required) {
    return compareVersions(version, required) >= 0;
}

/** Build the frozen capability table for a Shell version. */
export function buildCapabilities(version) {
    const v = tupleOf(version);
    const atLeast = (major, minor = 0) => versionAtLeast(v, [major, minor]);
    const coglUniformArrays = (atLeast(48, 6) && !atLeast(49, 0)) ||
        atLeast(49, 1);
    return Object.freeze({
        accentColor: atLeast(47),
        actorContext: atLeast(47),
        boxOrientation: atLeast(48),
        modernGrab: atLeast(49),
        modernMaximized: atLeast(49),
        nativeWindowTags: atLeast(49),
        x11Decorations: atLeast(46) && !atLeast(52),
        coglUniformArrays,
        externalConstraint: atLeast(50),
        nativeCursor: atLeast(50),
    });
}
