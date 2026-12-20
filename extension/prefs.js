import GLib from 'gi://GLib';

import {debugLog, setDebugLogging} from './lib/infra/log.js';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {buildPreferencesWindow} from './lib/prefs/window.js';

export default class SsdFramePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        setDebugLogging(GLib.getenv('SSD_FRAME_DEBUG') === '1' ||
            settings.get_boolean('debug-logging'));
        buildPreferencesWindow(window, settings);
        debugLog('[ssd-frame-prefs] window filled');
    }
}
