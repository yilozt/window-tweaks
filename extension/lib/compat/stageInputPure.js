// Pure tracker for temporary X11 stage input-region actors.
// Runtime: none (pure). Kept free of GI imports.

/**
 * Keep at most one hovered actor in the Shell X11 input region. The Shell
 * ignores the region on Wayland, and callers still choose when to track.
 */
export function createStageInputTracker({getLayout = () => null,
    isX11 = () => false, onError = null} = {}) {
    let tracked = null;

    const report = (action, error) => {
        try {
            onError?.(action, error);
        } catch (_e) {
            // Diagnostics must never break cursor cleanup.
        }
    };
    const untrack = action => {
        const actor = tracked;
        if (!actor)
            return false;
        tracked = null;
        let layout = null;
        try {
            layout = getLayout();
        } catch (error) {
            report(`${action}-layout`, error);
        }
        if (typeof layout?.untrackChrome !== 'function')
            return false;
        try {
            layout.untrackChrome(actor);
            return true;
        } catch (error) {
            report(`${action}-untrack`, error);
            return false;
        }
    };

    return {
        /** Track actor on X11, replacing any previously tracked actor. */
        sync(actor) {
            if (!actor || !isX11()) {
                untrack('sync');
                return false;
            }
            if (tracked === actor)
                return true;
            untrack('switch');
            const layout = getLayout();
            if (typeof layout?.trackChrome !== 'function')
                return false;
            try {
                layout.trackChrome(actor, {affectsInputRegion: true});
                tracked = actor;
                return true;
            } catch (error) {
                report('track', error);
                return false;
            }
        },

        /** Stop tracking actor if it is the active one. */
        release(actor) {
            if (!actor || tracked !== actor)
                return false;
            return untrack('release');
        },

        /** The currently tracked actor, or null. */
        current() {
            return tracked;
        },
    };
}
