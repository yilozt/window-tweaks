// Pure feature-lifecycle contracts shared by TrackerContext and features.
//
// This module has no Shell, GI or runtime-version dependencies so the service
// registry, theme state and disable handoff rules can be tested without a
// Shell process.

/**
 * Named feature services with explicit registration and requirement checks.
 *
 * A provider owns the service and registers it during enable(); a consumer
 * declares it in `static requires` and resolves it with require(). Duplicate
 * or missing registrations fail loudly instead of exposing a nullable field.
 */
export class FeatureServices {
    constructor(initial = null) {
        this._services = new Map();
        if (initial instanceof Map) {
            for (const [name, service] of initial)
                this.provide(name, service);
        } else if (initial && typeof initial === 'object') {
            for (const [name, service] of Object.entries(initial))
                this.provide(name, service);
        }
    }

    provide(name, service) {
        if (typeof name !== 'string' || name.length === 0)
            throw new TypeError('service name must be a non-empty string');
        if (service === null || service === undefined)
            throw new TypeError(`service "${name}" must not be null`);
        if (this._services.has(name))
            throw new Error(`service "${name}" is already registered`);
        this._services.set(name, service);
        return service;
    }

    require(name, requester = '') {
        if (!this._services.has(name)) {
            const subject = requester ? `${requester} requires` : 'missing';
            throw new Error(`${subject} service "${name}"`);
        }
        return this._services.get(name);
    }

    get(name) {
        return this._services.has(name) ? this._services.get(name) : null;
    }

    has(name) {
        return this._services.has(name);
    }

    revoke(name, service) {
        if (this._services.get(name) !== service)
            return false;
        this._services.delete(name);
        return true;
    }
}

/**
 * Explicit handoff for a pending disable action.
 *
 * DisableGuardFeature owns the handoff and records {stopProxy, relaunch} when
 * the confirmation dialog is accepted (or when no managed apps are open).
 * ProxySessionFeature reads stopProxy during its reverse-order disable; then
 * DisableGuardFeature reads relaunch, clears the handoff and schedules the
 * relaunches after the proxy has stopped.
 */
export class DisableHandoff {
    constructor() {
        this._intent = null;
    }

    /** Record an intent, or pass null/undefined to cancel a failed request. */
    request(action) {
        if (action === null || action === undefined) {
            this._intent = null;
            return null;
        }
        if (typeof action !== 'object' ||
            typeof action.stopProxy !== 'boolean' ||
            (action.relaunch !== null && action.relaunch !== undefined &&
                !Array.isArray(action.relaunch))) {
            throw new TypeError('invalid disable intent');
        }
        const relaunch = Array.isArray(action.relaunch) &&
            action.relaunch.length > 0
            ? Object.freeze([...action.relaunch])
            : null;
        this._intent = Object.freeze({
            stopProxy: action.stopProxy,
            relaunch,
        });
        return this._intent;
    }

    /** Whether the confirmed disable has to stop the decoration proxy. */
    get stopProxy() {
        return this._intent?.stopProxy === true;
    }

    /** Relaunch specifications captured before the proxy stopped. */
    get relaunch() {
        return this._intent?.relaunch ?? null;
    }

    clear() {
        this._intent = null;
    }
}

/**
 * Theme data shared by StyleWatcherFeature (owner), CsdRounderFeature and the
 * tracker's effective-height/radius helpers. The owner updates it explicitly;
 * consumers only read the getters.
 */
export class ThemeState {
    constructor() {
        this._systemStyle = null;
        this._userStyle = null;
        this._accent = '';
    }

    get systemStyle() {
        return this._systemStyle;
    }

    get userStyle() {
        return this._userStyle;
    }

    get accent() {
        return this._accent;
    }

    setSystemStyle(style) {
        this._systemStyle = style ?? null;
    }

    setUserStyle(style, accent = '') {
        this._userStyle = style ?? null;
        this._accent = accent ?? '';
    }
}
