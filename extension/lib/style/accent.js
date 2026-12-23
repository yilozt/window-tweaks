// The desktop accent colour reported with the style snapshot. A user gtk.css
// accent overrides this in the tracker. The compat layer falls back to the
// default blue on GNOME 46 where the accent API is missing.

export {systemAccent} from '../compat/theme.js';
