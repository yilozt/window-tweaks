import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {FrameTracker} from './lib/tracker.js';

export default class SsdFrameShellExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._tracker = new FrameTracker(this._settings, this.path,
            this.metadata.uuid);
        this._tracker.enable();
    }

    disable() {
        this._tracker?.destroy();
        this._tracker = null;
        this._settings = null;
    }

}
