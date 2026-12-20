// The desktop accent colour, for the few places the chrome uses it (the snap
// preview). A user gtk.css accent overrides this in the tracker.

import St from 'gi://St';

const ACCENTS = new Map([
    [St.SystemAccentColor.BLUE, '#3584e4'],
    [St.SystemAccentColor.TEAL, '#2190a4'],
    [St.SystemAccentColor.GREEN, '#3a944a'],
    [St.SystemAccentColor.YELLOW, '#c88800'],
    [St.SystemAccentColor.ORANGE, '#ed5b00'],
    [St.SystemAccentColor.RED, '#e62d42'],
    [St.SystemAccentColor.PINK, '#d56199'],
    [St.SystemAccentColor.PURPLE, '#9141ac'],
    [St.SystemAccentColor.SLATE, '#6f8396'],
]);

export function systemAccent() {
    try {
        return ACCENTS.get(St.Settings.get().accentColor) ?? '#3584e4';
    } catch (_e) {
        return '#3584e4';
    }
}
