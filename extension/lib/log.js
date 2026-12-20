// Debug logging switch shared by the Shell extension and its proxy reader.
//
// Normal use keeps the journal quiet: window/layout/style/colour diagnostics
// and the proxy's stdout/stderr are only forwarded while debug logging is
// enabled from the preferences window (or SSD_FRAME_DEBUG=1 for the private
// test shells).

let debugEnabled = false;

/** Enable or disable diagnostic logging at runtime. */
export function setDebugLogging(enabled) {
    debugEnabled = Boolean(enabled);
}

/** Whether diagnostic logging is currently enabled. */
export function isDebugLoggingEnabled() {
    return debugEnabled;
}

/** Write one diagnostic line only while debug logging is enabled. */
export function debugLog(...args) {
    if (debugEnabled)
        console.log(...args);
}
