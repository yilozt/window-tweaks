// Standalone pure tests for feature service registration, theme state and the
// explicit disable intent handoff.
//
// Run with: gjs -m tests/test-contracts.gjs
// No GNOME Shell, GI module, display or Shell config is touched.

import {buildCapabilities}
    from '../extension/lib/compat/version.js';
import {
    DisableHandoff,
    FeatureServices,
    ThemeState,
} from '../extension/lib/features/contracts.js';
import {
    x11DialogWatchAllowed,
    x11SkipReason,
} from '../extension/lib/features/x11Decorations/gating.js';
import {
    ProxyTagCache,
    diffProxyTagEntries,
    matchProxyTags,
    parseProxyTagFrame,
    proxyTagEntryMatchKeys,
    sameProxyTagEntry,
} from '../extension/lib/core/tagMatcher.js';
import {ProxyTagIndex}
    from '../extension/lib/features/proxyTags/entryIndex.js';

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

// X11 decoration helper gating: setting, DISPLAY and binary are required.
{
    check(x11SkipReason({enabled: false, display: ':0', binary: true}),
        'disabled', 'x11 helper respects the setting');
    check(x11SkipReason({enabled: true, display: '', binary: true}),
        'no DISPLAY', 'x11 helper needs DISPLAY');
    check(x11SkipReason({enabled: true, display: ':0', binary: false}),
        'ssd-decoration-proxy binary not found',
        'x11 helper needs the proxy binary');
    check(x11SkipReason({enabled: true, display: ':0', binary: true}),
        null, 'x11 helper starts when all conditions hold');
}

// Transient X11 dialog watch gate requires the setting, supported Shell and
// an available takeover path.
{
    check(x11DialogWatchAllowed({enabled: true, supported: true}), true,
        'x11 dialog watch allowed when setting and Shell support hold');
    check(x11DialogWatchAllowed({enabled: false, supported: true}), false,
        'x11 dialog watch disabled with setting off');
    check(x11DialogWatchAllowed({enabled: true, supported: false}), false,
        'x11 dialog watch disabled on unsupported Shell 45');
    check(x11DialogWatchAllowed({
        enabled: true,
        supported: true,
        available: false,
    }), false, 'x11 dialog watch disabled without a live helper');

    check(buildCapabilities('45').x11Decorations, false,
        'Shell 45 has no X11 decoration takeover');
    check(buildCapabilities('46').x11Decorations, true,
        'Shell 46 supports X11 decoration takeover');
    check(buildCapabilities('48').x11Decorations, true,
        'Shell 48 supports X11 decoration takeover');
    check(buildCapabilities('51').x11Decorations, true,
        'Shell 51 supports X11 decoration takeover');
    check(buildCapabilities('52').x11Decorations, false,
        'Shell 52 is outside the supported takeover range');
}

// Channel parsing modes: proxy requires a PID; XID requires a positive win.
{
    const proxyFrame = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 600,
        full: true,
        entries: [{
            client: 2,
            win: 7,
            pid: 900,
            app_id: 'org.example.App',
            title: 'Shared',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    }));
    check(proxyFrame.entries.length, 1, 'proxy entry with pid parses');
    check('matchXid' in proxyFrame.entries[0], false,
        'proxy-mode entry has no matchXid');
    check('matchPid' in proxyFrame.entries[0], false,
        'proxy-mode entry has no legacy matchPid');
    check(proxyFrame.entries[0].pid, 900, 'proxy entry keeps its client pid');

    const proxyNoPid = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 600,
        full: true,
        entries: [{client: 2, win: 7, tag: 'ssd-frame:ssd'}],
    }));
    check(proxyNoPid.entries.length, 0,
        'proxy entry without pid is rejected');

    const xidFrame = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{
            client: 3,
            win: 0x111,
            app_id: 'org.example.App',
            title: 'X11',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }, {
            client: 4,
            win: 0x222,
            pid: 0,
            tag: 'ssd-frame:none',
        }],
    }), {matchBy: 'xid'});
    check(xidFrame.entries.length, 2, 'xid entries parse with pid 0/absent');
    check(xidFrame.entries[0].pid, 0, 'missing pid normalizes to 0');
    check(xidFrame.entries[0].matchXid, 0x111,
        'xid entry carries its window XID');
    check(xidFrame.entries[1].matchXid, 0x222,
        'explicit zero pid is accepted in xid mode');

    const xidNoWin = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{client: 3, win: 0, pid: 900, tag: 'ssd-frame:ssd'}],
    }), {matchBy: 'xid'});
    check(xidNoWin.entries.length, 0,
        'xid entry without a positive win is rejected');
}

// XID exact matching is authoritative; Wayland proxy entries match by PID.
{
    const proxyFrame = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 600,
        full: true,
        entries: [{
            client: 2,
            win: 7,
            pid: 900,
            app_id: 'org.example.App',
            title: 'Shared',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    }));
    const xidFrame = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{
            client: 3,
            win: 0x308,
            pid: 910,
            app_id: 'org.example.App',
            title: 'Shared',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:csd',
        }],
    }), {matchBy: 'xid'});
    const matched = matchProxyTags(
        [...proxyFrame.entries, ...xidFrame.entries],
        [
            {key: 'wayland', order: 1, pid: 600,
                appIds: ['org.example.app'], title: 'Shared',
                width: 320, height: 220},
            {key: 'x11', order: 2, pid: 910, xid: 0x308,
                appIds: ['org.example.app'], title: 'Shared',
                width: 320, height: 220},
        ]);
    check(matched.get('wayland'), 'ssd-frame:ssd',
        'Wayland proxy entry matches the proxy pid');
    check(matched.get('x11'), 'ssd-frame:csd',
        'XID entry matches the window XID');
    check(matched.size, 2, 'mixed proxy and XID entries match once each');

    const xidAuthoritative = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{
            client: 3,
            win: 0x111,
            app_id: 'org.other',
            title: 'Different',
            geometry: [0, 0, 100, 100],
            tag: 'ssd-frame:ssd',
        }],
    }), {matchBy: 'xid'}).entries[0];
    const xidWindow = {key: 'w', order: 1, pid: 900, xid: 0x111,
        appIds: ['org.example.app'], title: 'Shared',
        width: 320, height: 220};
    check(matchProxyTags([xidAuthoritative], [xidWindow]).get('w'),
        'ssd-frame:ssd',
        'exact XID ignores app_id, title and geometry differences');

    const mismatchXid = {...xidWindow, xid: 0x222};
    check(matchProxyTags([xidAuthoritative], [mismatchXid]).size, 0,
        'mismatched XID with the same PID does not match');

    const siblingWindow = {...xidWindow, key: 'sibling', xid: 0x222,
        order: 2};
    check(matchProxyTags([xidAuthoritative], [siblingWindow]).size, 0,
        'same-PID sibling with another XID is not matched');

    const proxyForPid = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 900,
        full: true,
        entries: [{
            client: 2,
            win: 7,
            pid: 500,
            app_id: 'org.example.App',
            title: 'Shared',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:csd',
        }],
    })).entries[0];
    check(matchProxyTags([proxyForPid], [xidWindow]).get('w'),
        'ssd-frame:csd', 'proxy entry alone matches the proxy PID');
    check(matchProxyTags([proxyForPid, xidAuthoritative], [xidWindow])
        .get('w'), 'ssd-frame:ssd', 'XID match takes precedence over PID');

    const proxyWithWin = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 600,
        full: true,
        entries: [{
            client: 2,
            win: 0x111,
            pid: 500,
            app_id: 'org.example.App',
            title: 'Shared',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    })).entries[0];
    check(matchProxyTags([proxyWithWin], [
        {...xidWindow, pid: 777},
    ]).size, 0, "Wayland entry 'win' does not match by XID");
}

// Unavailable-XID fallback uses conservative PID identity rules only.
{
    const withPid = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{
            client: 3,
            win: 0x111,
            pid: 900,
            app_id: 'org.example.App',
            title: 'Old Title',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    }), {matchBy: 'xid'}).entries[0];
    const noPid = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{
            client: 3,
            win: 0x111,
            app_id: 'org.example.App',
            title: 'Old Title',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    }), {matchBy: 'xid'}).entries[0];
    const noXidWindow = {key: 'old', order: 1, pid: 900, xid: 0,
        appIds: ['org.example.app'], title: 'Old Title',
        width: 320, height: 220};
    check(matchProxyTags([withPid], [noXidWindow]).get('old'),
        'ssd-frame:ssd', 'xid=0 window uses conservative PID fallback');
    check(matchProxyTags([withPid], [
        {...noXidWindow, xid: undefined, title: 'New Title'},
    ]).get('old'), 'ssd-frame:ssd',
    'undefined XID falls back on matching app_id after title change');
    check(matchProxyTags([withPid], [
        {...noXidWindow, xid: Number.NaN, appIds: ['org.other']},
    ]).get('old'), 'ssd-frame:ssd',
    'NaN XID falls back on matching title after class change');
    check(matchProxyTags([noPid], [noXidWindow]).size, 0,
        'XID entry without PID cannot match a xid=0 window');

    const geometryOnly = {key: 'geom-only', order: 2, pid: 900, xid: 0,
        appIds: ['org.other'], title: 'Different', width: 320, height: 220};
    check(matchProxyTags([withPid], [geometryOnly]).size, 0,
        'xid=0 geometry-only sibling is rejected');
    check(matchProxyTags([withPid], [
        {...noXidWindow, isX11: false},
    ]).size, 0, 'non-X11 xid=0 window does not use XID fallback');

    const ambiguousA = {...noXidWindow, key: 'A', order: 1};
    const ambiguousB = {...noXidWindow, key: 'B', order: 2};
    check(matchProxyTags([withPid], [ambiguousA, ambiguousB]).size, 0,
        'ambiguous xid=0 same-PID fallback is skipped');

    const xidBad = {...noXidWindow, key: 'bad', pid: 901,
        xid: Number.NaN};
    check(matchProxyTags([withPid], [xidBad]).size, 0,
        'NaN XID is never treated as an XID match');
}

// Deterministic ordering retains Wayland proxy tie-breaks across updates.
{
    const makeEntries = (title, width) => {
        const frame = parseProxyTagFrame(JSON.stringify({
            version: 1,
            proxy_pid: 600,
            full: true,
            entries: [
                {client: 1, win: 1, pid: 800, app_id: 'app',
                    title, geometry: [0, 0, width, 200],
                    tag: 'ssd-frame:ssd'},
                {client: 1, win: 2, pid: 800, app_id: 'app',
                    title, geometry: [0, 0, width, 200],
                    tag: 'ssd-frame:csd'},
            ],
        }));
        return frame.entries;
    };
    const windows = (title, width) => [
        {key: 'w1', order: 1, pid: 600, appIds: ['app'],
            title, width, height: 200},
        {key: 'w2', order: 2, pid: 600, appIds: ['app'],
            title, width, height: 200},
    ];
    const initial = matchProxyTags(makeEntries('Same', 320),
        windows('Same', 320));
    check(initial.get('w1'), 'ssd-frame:ssd',
        'initial proxy tie assigns the first sorted entry');
    check(initial.get('w2'), 'ssd-frame:csd',
        'initial proxy tie assigns the second sorted entry');

    const updated = makeEntries('Renamed', 400);
    const after = matchProxyTags([updated[1], updated[0]],
        windows('Renamed', 400));
    check(after.get('w1'), 'ssd-frame:ssd',
        'repeated Wayland update keeps the first window tag');
    check(after.get('w2'), 'ssd-frame:csd',
        'repeated Wayland update keeps the second window tag');
}

// Owner entry diffing reports namespaced match keys, not overloaded PIDs.
{
    const proxyEntry = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 600,
        full: true,
        entries: [{
            client: 2,
            win: 7,
            pid: 900,
            app_id: 'org.example.App',
            title: 'Example',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    })).entries[0];
    const proxySame = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 600,
        full: true,
        entries: [{
            client: 2,
            win: 7,
            pid: 900,
            app_id: 'org.example.App',
            title: 'Example',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    })).entries[0];
    const proxyChanged = {...proxySame, tag: 'ssd-frame:none'};
    const xidEntry = (win, pid, tag = 'ssd-frame:ssd') =>
        parseProxyTagFrame(JSON.stringify({
            version: 1,
            proxy_pid: 610,
            full: true,
            entries: [{
                client: 3,
                win,
                pid,
                app_id: 'org.example.App',
                title: 'Example',
                geometry: [0, 0, 320, 220],
                tag,
            }],
        }), {matchBy: 'xid'}).entries[0];
    const xid = xidEntry(0x111, 910);
    const xidSame = xidEntry(0x111, 910);
    const xidPidChange = xidEntry(0x111, 912);
    const xidOther = xidEntry(0x222, 911);

    check(proxyTagEntryMatchKeys(proxyEntry).join(','), 'pid:600',
        'proxy entry exposes its proxy PID key');
    check(proxyTagEntryMatchKeys(xid).join(','), 'xid:273,pid:910',
        'xid entry exposes XID and fallback PID keys');
    check(proxyTagEntryMatchKeys(xidEntry(0x333, 0)).join(','),
        'xid:819', 'xid entry without PID exposes only its XID key');
    check(sameProxyTagEntry(proxyEntry, proxySame), true,
        'identical proxy entries compare equal');
    check(sameProxyTagEntry(xid, xidSame), true,
        'identical XID entries compare equal');
    check(sameProxyTagEntry(xid, {...xid, matchXid: 0x999}), false,
        'matchXid participates in entry equality');

    const unchanged = diffProxyTagEntries([proxyEntry, xid],
        [proxySame, xid]);
    check(unchanged.affectedKeys.length, 0,
        'unchanged entries affect no match key');
    check(unchanged.changed.length, 0, 'unchanged entries have no diff');

    const mixed = diffProxyTagEntries([proxyEntry, xid],
        [proxyChanged, xid]);
    check(mixed.affectedKeys.join(','), 'pid:600',
        'changed proxy entry affects only its PID key');
    check(mixed.changed.length, 1, 'proxy change reports one diff');

    const changedXid = diffProxyTagEntries([xid], [
        xidEntry(0x111, 910, 'ssd-frame:csd'),
    ]);
    check(changedXid.affectedKeys.includes('xid:273'), true,
        'changed XID entry affects its XID key');
    check(changedXid.affectedKeys.includes('pid:910'), true,
        'changed XID entry affects its fallback PID key');
    check(changedXid.affectedKeys.length, 2,
        'changed XID entry reports exactly its two keys');

    const pidChange = diffProxyTagEntries([xid], [xidPidChange]);
    check(pidChange.affectedKeys.includes('xid:273'), true,
        'PID change keeps the XID key affected');
    check(pidChange.affectedKeys.includes('pid:910') &&
        pidChange.affectedKeys.includes('pid:912'), true,
        'PID change affects old and new fallback PID keys');

    const removed = diffProxyTagEntries([xid, xidOther], [xidOther]);
    check(removed.removed.length, 1, 'removed XID entry reported');
    check(removed.affectedKeys.sort().join(','), 'pid:910,xid:273',
        'removed XID entry reports its namespaced keys');
    const added = diffProxyTagEntries([xidOther], [xid, xidOther]);
    check(added.added.length, 1, 'added XID entry reported');
    check(added.affectedKeys.sort().join(','), 'pid:910,xid:273',
        'added XID entry reports its namespaced keys');
    const cleared = diffProxyTagEntries([xid], []);
    check(cleared.removed.length, 1, 'clearing owner removes entry');
    check(cleared.affectedKeys.sort().join(','), 'pid:910,xid:273',
        'cleared owner reports entry keys');
}

// Pure owner index handles incremental XID updates, full replacement and
// owner disconnect with namespaced keys.
{
    const make = (proxyPid, client, win, pid, tag, xidMode = false) =>
        parseProxyTagFrame(JSON.stringify({
            version: 1,
            proxy_pid: proxyPid,
            full: true,
            entries: [{
                client,
                win,
                pid,
                app_id: 'org.example.App',
                title: 'Example',
                geometry: [0, 0, 320, 220],
                tag,
            }],
        }), xidMode ? {matchBy: 'xid'} : {}).entries[0];

    const wayland = make(600, 1, 1, 500, 'ssd-frame:ssd');
    const xidA = make(610, 2, 0x111, 900, 'ssd-frame:ssd', true);
    const xidB = make(610, 3, 0x222, 0, 'ssd-frame:csd', true);
    const index = new ProxyTagIndex();
    index.load([wayland, xidA, xidB]);
    check(index.entriesForMatchKey('pid:600').length, 1,
        'index loads Wayland proxy PID key');
    check(index.entriesForMatchKey('xid:273').length, 1,
        'index loads XID key');
    check(index.entriesForMatchKey('pid:900').length, 1,
        'index loads fallback PID key for an XID entry');
    check(index.entriesForMatchKey('xid:546').length, 1,
        'index loads a pid-less XID key');
    check(index.entriesForMatchKey('pid:546').length, 0,
        'pid-less XID entry has no PID key');

    const updatedA = make(610, 2, 0x111, 900, 'ssd-frame:csd', true);
    const affected = index.applyDelta(610, [updatedA], []);
    check(affected.includes('xid:273'), true,
        'incremental XID update affects the XID key');
    check(affected.includes('pid:900'), true,
        'incremental XID update affects the fallback PID key');
    check(affected.length, 2, 'incremental XID update affects only two keys');
    check(index.entriesForMatchKey('xid:273')[0].tag, 'ssd-frame:csd',
        'incremental update replaces the XID entry');
    check(index.entriesForMatchKey('pid:900')[0].tag, 'ssd-frame:csd',
        'incremental update replaces the fallback PID entry');
    check(index.entriesForMatchKey('pid:600')[0].tag, 'ssd-frame:ssd',
        'incremental XID update leaves other owner untouched');

    const pidMoved = make(610, 2, 0x111, 912, 'ssd-frame:ssd', true);
    const pidAffected = index.applyDelta(610, [pidMoved], []);
    assert(pidAffected.includes('pid:900') &&
        pidAffected.includes('pid:912') &&
        pidAffected.includes('xid:273'),
    'incremental PID change rekeys old/new fallback keys');
    check(index.entriesForMatchKey('pid:900').length, 0,
        'old fallback PID bucket is cleared');
    check(index.entriesForMatchKey('pid:912').length, 1,
        'new fallback PID bucket is filled');
    check(index.entriesForMatchKey('xid:273').length, 1,
        'XID bucket keeps the rekeyed entry');

    const removed = index.applyDelta(610, [], [{client: 3, win: 0x222}]);
    check(removed.join(','), 'xid:546',
        'incremental removal reports the removed XID key only');
    check(index.entriesForMatchKey('xid:546').length, 0,
        'incremental removal drops the entry');
    check(index.entriesForMatchKey('pid:912').length, 1,
        'incremental removal keeps the sibling');

    const xidC = make(610, 2, 0x333, 920, 'ssd-frame:ssd', true);
    const replaced = index.replaceOwner(610, [xidC]);
    assert(replaced.includes('xid:273') &&
        replaced.includes('pid:912') &&
        replaced.includes('xid:819') &&
        replaced.includes('pid:920'),
    'full frame replacement reports all changed namespaced keys');
    assert(index.entriesForMatchKey('xid:273').length === 0 &&
        index.entriesForMatchKey('pid:912').length === 0,
    'full frame replacement drops old XID entries');
    assert(index.entriesForMatchKey('xid:819').length === 1 &&
        index.entriesForMatchKey('pid:920').length === 1,
    'full frame replacement installs new XID entries');
    check(index.entriesForMatchKey('pid:600').length, 1,
        'full frame replacement leaves other owners untouched');

    const disconnected = index.removeOwner(610);
    assert(disconnected.includes('xid:819') &&
        disconnected.includes('pid:920'),
    'owner disconnect reports the lost namespaced keys');
    assert(index.entriesForMatchKey('xid:819').length === 0 &&
        index.entriesForMatchKey('pid:920').length === 0,
    'owner disconnect drops the owner entries');
    check(index.entriesForMatchKey('pid:600').length, 1,
        'owner disconnect keeps other owners');

    const overlapInitial = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{
            client: 2,
            win: 0x444,
            pid: 950,
            app_id: 'org.example.App',
            title: 'Old',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    }), {matchBy: 'xid'});
    const overlapDelta = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: false,
        entries: [{
            client: 2,
            win: 0x444,
            pid: 950,
            app_id: 'org.example.App',
            title: 'New',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
        removed: [[2, 0x444]],
    }), {matchBy: 'xid'});
    const overlapCache = new ProxyTagCache();
    const overlapIndex = new ProxyTagIndex();
    overlapCache.applyFrame(overlapInitial);
    overlapIndex.load(overlapInitial.entries);
    check(overlapCache.applyFrame(overlapDelta), true,
        'cache accepts overlapping XID delta');
    const overlapAffected = overlapIndex.applyDelta(610,
        overlapDelta.entries, overlapDelta.removed);
    assert(overlapAffected.includes('xid:1092') &&
        overlapAffected.includes('pid:950'),
    'overlap delta reports the XID and fallback PID keys');
    check(overlapCache.entriesFor(610).length, 0,
        'cache overlap final state is removed');
    assert(overlapIndex.entriesForMatchKey('xid:1092').length === 0 &&
        overlapIndex.entriesForMatchKey('pid:950').length === 0,
    'index overlap final state agrees with cache removal');

    const reverse = new ProxyTagIndex();
    const second = make(700, 1, 2, 800, 'ssd-frame:csd');
    const first = make(700, 1, 1, 800, 'ssd-frame:ssd');
    reverse.load([second, first]);
    const sorted = reverse.entriesForMatchKey('pid:700');
    check(sorted[0].tag, 'ssd-frame:ssd',
        'index sorts entries deterministically by key');
    check(sorted[1].tag, 'ssd-frame:csd',
        'index keeps the second deterministic entry');
}

console.log(`contracts: ${checks} checks passed`);
