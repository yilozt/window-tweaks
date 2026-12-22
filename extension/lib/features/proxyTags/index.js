// Window tag source assembly across GNOME Shell 46-51.
//
// The tracker, CSD rounder and disable guard depend only on the tag source
// interface (`enable`, `disable`, `tagFor`, `addWindow`, `removeWindow`,
// `refreshWindow`). The version capability selects the backend once here:
// native Meta.Window.get_tag() on 49+, proxy channel matching on 46-48.

import {supportsNativeWindowTags} from '../../compat/tags.js';
import {NativeTagSource} from './nativeSource.js';
import {ProxyTagSource} from './proxySource.js';

export function createWindowTagSource({onChange = null} = {}) {
    return supportsNativeWindowTags
        ? new NativeTagSource({onChange})
        : new ProxyTagSource({onChange});
}

export {NativeTagSource, ProxyTagSource};
