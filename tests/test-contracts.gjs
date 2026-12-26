// Standalone pure tests for feature service registration, theme state and the
// explicit disable intent handoff.
//
// Run with: gjs -m tests/test-contracts.gjs
// No GNOME Shell, GI module, display or Shell config is touched.

import {
    DisableHandoff,
    FeatureServices,
    ThemeState,
} from '../extension/lib/features/contracts.js';
import {x11SkipReason}
    from '../extension/lib/features/x11Decorations/gating.js';

let checks = 0;

function assert(condition, label) {
    checks++;
    if (!condition)
        throw new Error(`FAIL: ${label}`);
}

function check(value, expected, label) {
    assert(Object.is(value, expected),
        `${label}: expected ${JSON.stringify(expected)}, ` +
        `got ${JSON.stringify(value)}`);
}

function throws(fn, pattern, label) {
    checks++;
    try {
        fn();
    } catch (e) {
        if (pattern.test(String(e)))
            return;
        throw new Error(`FAIL: ${label}: unexpected error ${e}`);
    }
    throw new Error(`FAIL: ${label}: expected an error`);
}

// Named service registry validates ownership, duplicates and requirements.
{
    const services = new FeatureServices();
    const first = {name: 'first'};
    const second = {name: 'second'};

    check(services.has('first'), false, 'empty registry has no service');
    check(services.get('first'), null, 'missing optional service is null');
    throws(() => services.require('first'), /missing service "first"/,
        'missing required service rejected');
    throws(() => services.require('first', 'feature "demo"'),
        /feature "demo" requires service "first"/,
        'missing service names requester');
    throws(() => services.provide('', first), /non-empty string/,
        'empty service name rejected');
    throws(() => services.provide('empty', null), /must not be null/,
        'null service rejected');

    check(services.provide('first', first), first, 'provide returns service');
    check(services.has('first'), true, 'provided service is present');
    check(services.require('first'), first, 'require returns service');
    check(services.get('first'), first, 'optional lookup returns service');
    throws(() => services.provide('first', second), /already registered/,
        'duplicate service rejected');

    check(services.revoke('first', second), false,
        'wrong owner cannot revoke service');
    check(services.has('first'), true, 'failed revoke keeps service');
    check(services.revoke('first', first), true, 'owner revokes service');
    check(services.has('first'), false, 'revoked service is gone');
    check(services.revoke('first', first), false,
        'revoking twice is harmless');

    const fromObject = new FeatureServices({a: first, b: second});
    check(fromObject.require('a'), first, 'object initial services');
    check(fromObject.require('b'), second, 'second object service');
    const fromMap = new FeatureServices(new Map([['a', first]]));
    check(fromMap.require('a'), first, 'map initial services');
}

// The disable handoff keeps stop/relaunch intent immutable and separable.
{
    const handoff = new DisableHandoff();
    check(handoff.stopProxy, false, 'initial stopProxy false');
    check(handoff.relaunch, null, 'initial relaunch null');

    const specs = [{kind: 'desktop', id: 'org.example.App', name: 'Example'}];
    const intent = handoff.request({stopProxy: true, relaunch: specs});
    check(handoff.stopProxy, true, 'confirmed handoff stops proxy');
    assert(handoff.relaunch !== specs, 'relaunch list is copied');
    check(handoff.relaunch.length, 1, 'relaunch list kept');
    check(handoff.relaunch[0].id, 'org.example.App', 'relaunch entry kept');
    assert(Object.isFrozen(intent), 'intent snapshot frozen');
    assert(Object.isFrozen(handoff.relaunch), 'relaunch snapshot frozen');
    specs.push({kind: 'desktop', id: 'org.example.Other', name: 'Other'});
    check(handoff.relaunch.length, 1, 'caller cannot mutate handoff list');

    handoff.request({stopProxy: true, relaunch: []});
    check(handoff.stopProxy, true, 'empty relaunch still stops proxy');
    check(handoff.relaunch, null, 'empty relaunch normalizes to null');

    handoff.request({stopProxy: false, relaunch: null});
    check(handoff.stopProxy, false, 'detach handoff does not stop proxy');
    check(handoff.relaunch, null, 'detach handoff has no relaunch');

    throws(() => handoff.request({}), /invalid disable intent/,
        'intent without stopProxy rejected');
    throws(() => handoff.request({stopProxy: true, relaunch: 'no'}),
        /invalid disable intent/, 'non-array relaunch rejected');

    handoff.request({stopProxy: true, relaunch: specs});
    check(handoff.stopProxy, true, 'second confirmed handoff recorded');
    handoff.request(null);
    check(handoff.stopProxy, false, 'cancel clears stopProxy');
    check(handoff.relaunch, null, 'cancel clears relaunch');
    handoff.request({stopProxy: true, relaunch: null});
    handoff.clear();
    check(handoff.stopProxy, false, 'clear resets stopProxy');
}

// Theme state exposes read-only getters and owner-only updates.
{
    const theme = new ThemeState();
    check(theme.systemStyle, null, 'initial system style null');
    check(theme.userStyle, null, 'initial user style null');
    check(theme.accent, '', 'initial accent empty');

    const systemStyle = {radius: 15, layers: 2};
    theme.setSystemStyle(systemStyle);
    check(theme.systemStyle, systemStyle, 'system style updated');
    const userStyle = {radius: 12};
    theme.setUserStyle(userStyle, '#3584e4');
    check(theme.userStyle, userStyle, 'user style updated');
    check(theme.accent, '#3584e4', 'accent updated');
    theme.setSystemStyle(null);
    check(theme.systemStyle, null, 'system style clears to null');
    theme.setUserStyle(null);
    check(theme.userStyle, null, 'user style clears to null');
    check(theme.accent, '', 'cleared style resets accent');
}

// X11 decoration helper gating: native tags, DISPLAY and binary are required.
{
    check(x11SkipReason({nativeTags: false, display: ':0', binary: true}),
        'native window tags unavailable', 'x11 helper needs native tags');
    check(x11SkipReason({nativeTags: true, display: '', binary: true}),
        'no DISPLAY', 'x11 helper needs DISPLAY');
    check(x11SkipReason({nativeTags: true, display: ':0', binary: false}),
        'ssd-decoration-proxy binary not found',
        'x11 helper needs the proxy binary');
    check(x11SkipReason({nativeTags: true, display: ':0', binary: true}),
        null, 'x11 helper starts when all conditions hold');
}

console.log(`contracts: ${checks} checks passed`);
