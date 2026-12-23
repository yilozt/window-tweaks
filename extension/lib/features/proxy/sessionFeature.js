// Session proxy lifecycle feature.
//
// Starts the decoration proxy supervisor and decides on disable whether it
// must be stopped (a confirmed or unmanaged disable) or only detached (a
// disable that bypassed the confirmation dialog, e.g. Shell shutdown or a
// session-mode change). The proxy owns the connected clients' Wayland
// connections, so the distinction is what keeps a bypassing disable from
// silently killing them.

import {debugLog} from '../../infra/log.js';
import GLib from 'gi://GLib';

import {Feature} from '../feature.js';
import {SessionProxy, stopSessionProxy} from './process.js';

export class ProxySessionFeature extends Feature {
    static id = 'proxySession';
    static requires = ['disableIntent'];

    constructor() {
        super();
        this._sessionProxy = null;
        this._handoff = null;
    }

    enable(ctx) {
        super.enable(ctx);
        this._handoff = ctx.require('disableIntent');
        const upstreamDisplay = GLib.getenv('WAYLAND_DISPLAY');
        // The session proxy stays alive across an unconfirmed disable: open
        // SSD clients are connected to it and would exit if it stopped.
        this._sessionProxy = new SessionProxy(ctx.extensionPath,
            upstreamDisplay);
        this._sessionProxy.start();
    }

    disable() {
        if (this._handoff?.stopProxy) {
            // The confirmed disable stops the proxy, closing every SSD
            // client connected to it, so the lifecycle stays clean.
            stopSessionProxy();
            debugLog('[window-tweaks] proxy stopped for disable');
        } else {
            // A bypassing disable only detaches: the proxy owns the open
            // Wayland connections and stays alive for this Shell session.
            this._sessionProxy?.destroy();
        }
        this._sessionProxy = null;
        this._handoff = null;
        super.disable();
    }
}
