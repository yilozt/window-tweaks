import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {buildPreferencesWindow} from './lib/prefsWindow.js';

export default class SsdFramePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        buildPreferencesWindow(window, this.getSettings());
        console.log('[ssd-frame-prefs] window filled');
    }
}
