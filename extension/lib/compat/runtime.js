// The only compat module that reads the running Shell version.
// Runtime: imports Shell config (PACKAGE_VERSION). Every other runtime compat
// module imports SHELL_VERSION and CAPS from here.

import * as Config from 'resource:///org/gnome/shell/misc/config.js';

import {buildCapabilities, parseVersion} from './version.js';

export const SHELL_VERSION = parseVersion(Config.PACKAGE_VERSION);
export const CAPS = buildCapabilities(SHELL_VERSION);
