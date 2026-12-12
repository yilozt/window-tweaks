// Private test-shell helper for the ssd-frame end-to-end tests.
//
// The tests need input injection and screenshots inside the Shell process.
// This extension draws no UI. It only loads TestHook, which is inactive unless
// SSD_FRAME_TEST_HOOK=1.

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {TestHook} from './testHook.js';

export default class SsdFrameTestShell extends Extension {
    enable() {
        this._hook = new TestHook();
        this._hook.enable();
        console.log('[ssd-frame] enabled');
    }

    disable() {
        this._hook?.destroy();
        this._hook = null;
        console.log('[ssd-frame] disabled');
    }
}
